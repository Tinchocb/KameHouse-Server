package handlers

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	lru "github.com/hashicorp/golang-lru/v2"
	"github.com/labstack/echo/v4"
	"github.com/labstack/echo/v4/middleware"
	"github.com/rs/zerolog"
	"github.com/ziflex/lecho/v3"
	"golang.org/x/time/rate"
	"gorm.io/gorm"
	"kamehouse/internal/core"
	"kamehouse/internal/database/db"
	"kamehouse/internal/drive"
	util "kamehouse/internal/util/proxies"
)

// Límites por IP del socket (e.IPExtractor = ExtractIPDirect: no se puede
// falsificar con X-Forwarded-For). No por la cookie KameHouse-Client-Id: quien
// no la manda recibe un ID nuevo en cada request y nunca llegaría al límite.
const (
	// Authentication failures: burst of 5, then 1 every 5 s per IP.
	authRateLimit = rate.Limit(0.2)
	authRateBurst = 5
	// Resto de la API desde otra máquina (TV, celular): holgado para grillas de
	// imágenes y segmentos HLS, pero con techo.
	apiRateLimit = rate.Limit(100)
	apiRateBurst = 300
)

// limitersCache es seguro entre goroutines por si mismo (lru.Cache lleva su propio lock) y
// lru.New solo falla con tamano <= 0: no hace falta mutex externo ni reconstruirlo.
var limitersCache, _ = lru.New[string, *rate.Limiter](1000)

type authFailureBudget struct {
	mu      sync.Mutex
	limiter *rate.Limiter
}

var authBudgets, _ = lru.New[string, *authFailureBudget](1000)

func getLimiter(key string, r rate.Limit, b int) *rate.Limiter {
	if l, ok := limitersCache.Get(key); ok {
		return l
	}
	l := rate.NewLimiter(r, b)
	// PeekOrAdd es atomico: si otra goroutine creo el limitador entre el Get y aca, gana el primero.
	if prev, ok, _ := limitersCache.PeekOrAdd(key, l); ok {
		return prev
	}
	return l
}

func tooManyRequests(c echo.Context) error {
	if c.Response().Header().Get("Retry-After") == "" {
		c.Response().Header().Set("Retry-After", "1")
	}
	return c.JSON(http.StatusTooManyRequests, map[string]string{"error": "rate limit exceeded"})
}

// rateLimitFor pone techo a toda la API para clientes remotos; cuando trustLoopback
// es true, la app de escritorio que habla por loopback con su propio servidor queda exenta.
// Con trustLoopback en false (modo nube) ninguna conexión de loopback queda exenta: detrás
// de un proxy local, todas las peticiones parecen de loopback.
func rateLimitFor(trustLoopback bool) echo.MiddlewareFunc {
	return func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			path := c.Request().URL.Path

			// Health se cachea. Los fallos de autenticación tienen un límite separado.
			if path == "/api/health" || (trustLoopback && isLoopbackRequest(c)) {
				return next(c)
			}

			if !getLimiter("api:"+c.RealIP(), apiRateLimit, apiRateBurst).Allow() {
				return tooManyRequests(c)
			}
			return next(c)
		}
	}
}

// authorizeWithRateLimit applies the failure budget to real authentication
// entry points (API, status and WS), including loopback. Successful requests
// don't consume it, so HLS traffic doesn't exhaust a login-sized budget.
func authorizeWithRateLimit(c echo.Context, validate func() bool) (bool, error) {
	key := c.RealIP()
	budget, ok := authBudgets.Get(key)
	if !ok {
		budget = &authFailureBudget{limiter: rate.NewLimiter(authRateLimit, authRateBurst)}
		if previous, exists, _ := authBudgets.PeekOrAdd(key, budget); exists {
			budget = previous
		}
	}
	// Serialize the check and failure debit per IP: concurrent guesses must not
	// all validate against the same remaining token.
	budget.mu.Lock()
	defer budget.mu.Unlock()
	limiter := budget.limiter
	if limiter.Tokens() < 1 {
		c.Response().Header().Set("Retry-After", "5")
		return false, tooManyRequests(c)
	}
	if validate() {
		return true, nil
	}
	if !limiter.Allow() {
		c.Response().Header().Set("Retry-After", "5")
		return false, tooManyRequests(c)
	}
	return false, nil
}

// isGzipSkippedPath indicates which routes should bypass the Gzip middleware.
// Media chunks, video direct play, image proxies and websockets are already
// compressed binary data; gzip only burns CPU on them.
// In contrast, text and JSON endpoints under /api/v1/mediastream (e.g. subtitles,
// request container metadata, skip-times) benefit heavily from gzip compression.
func isGzipSkippedPath(path string) bool {
	return strings.HasPrefix(path, "/api/v1/mediastream/direct/play") ||
		strings.HasPrefix(path, "/api/v1/mediastream/transcode/") ||
		strings.HasPrefix(path, "/api/v1/mediastream/hls/") ||
		strings.HasPrefix(path, "/api/v1/mediastream/att/") ||
		strings.HasPrefix(path, "/api/v1/drive/play") ||
		strings.HasPrefix(path, "/api/v1/video-thumbnail") ||
		strings.HasPrefix(path, "/api/v1/video-storyboard") ||
		strings.HasPrefix(path, "/api/v1/image-proxy") ||
		strings.HasPrefix(path, "/api/v1/events") ||
		strings.HasPrefix(path, "/api/v1/ws")
}

type Handler struct {
	App                     *core.App
	driveOAuthMu            sync.Mutex
	driveOAuthStates        map[string]driveOAuthAttempt
	driveAutoSyncOnce       sync.Once
	driveBlockCacheOnce     sync.Once
	driveBlockCacheInst     *drive.BlockCache
	collectionBuildHook     func(context.Context) error
	onBeforeDiagnosticsLogs func()
}

func corsMiddleware(allowedOrigins []string) echo.MiddlewareFunc {
	// CORS — incluye cabeceras byte-range requeridas por el reproductor web de video
	return middleware.CORSWithConfig(middleware.CORSConfig{
		AllowOrigins: allowedOrigins,
		AllowMethods: []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions, http.MethodHead},
		AllowHeaders: []string{
			"Origin", "Content-Type", "Accept", "Cookie", "Authorization",
			"Range", "Accept-Ranges", "Content-Range", "If-Range",
			"X-KameHouse-Token",
		},
		ExposeHeaders: []string{
			"Accept-Ranges", "Content-Range", "Content-Length", "Content-Disposition",
			"Retry-After",
		},
		AllowCredentials: true,
		Skipper: func(c echo.Context) bool {
			// Skip CORS for health endpoint — handled manually with permissive headers
			return c.Path() == "/api/health"
		},
	})
}

func InitRoutes(app *core.App, e *echo.Echo) {
	allowedOrigins := app.Config.Server.CorsOrigins

	// CORS — fail-fast if wildcard "*" is present with AllowCredentials
	// (Echo + credentials + "*" = session hijack via reflected origin).
	if slices.Contains(allowedOrigins, "*") {
		app.Logger.Fatal().Msg("CORS: wildcard origin with credentials detected — rejecting to prevent session hijack. Remove '*' from CorsOrigins or disable credentials.")
	}

	e.Use(corsMiddleware(allowedOrigins))

	e.Use(crossOriginWriteGuardFor(allowedOrigins, !app.Cloud.Enabled))
	e.Use(rateLimitFor(!app.Cloud.Enabled))

	e.HTTPErrorHandler = CustomHTTPErrorHandler

	e.Use(TraceMiddleware(app.Logger))
	e.Use(apiNoSniffMiddleware)

	lechoLogger := lecho.From(*app.Logger)

	urisToSkip := []string{
		"/icons",
		"/api/v1/image-proxy",
		"/api/v1/mediastream/transcode/",
		"/api/v1/mediastream/direct/play",
		"/api/v1/mediastream/hls/",
		"/api/v1/video-thumbnail",
	}

	e.Use(lecho.Middleware(lecho.Config{
		Logger: lechoLogger,
		Enricher: func(c echo.Context, logger zerolog.Context) zerolog.Context {
			logger = logger.Str("file", c.Path())
			if traceID := GetTraceID(c.Request().Context()); traceID != "" {
				logger = logger.Str("trace_id", traceID)
			}
			return logger
		},
		Skipper: func(c echo.Context) bool {
			path := c.Request().URL.RequestURI()
			if filepath.Ext(c.Request().URL.Path) == ".txt" ||
				filepath.Ext(c.Request().URL.Path) == ".png" ||
				filepath.Ext(c.Request().URL.Path) == ".ico" {
				return true
			}
			for _, uri := range urisToSkip {
				if uri == path || strings.HasPrefix(path, uri) {
					return true
				}
			}
			return false
		},
	}))

	e.Use(middleware.Recover())

	e.Use(middleware.GzipWithConfig(middleware.GzipConfig{
		Level: 5,
		Skipper: func(c echo.Context) bool {
			return isGzipSkippedPath(c.Request().URL.Path)
		},
	}))

	e.Use(func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			// Vary: Origin siempre que hay CORS con credenciales.
			c.Response().Header().Set("Vary", "Origin")
			cookie, err := c.Cookie("KameHouse-Client-Id")
			clientID := ""
			if err == nil {
				// Validar formato UUID para evitar fijación/enumeración con valores forjados.
				if _, perr := uuid.Parse(strings.TrimSpace(cookie.Value)); perr == nil {
					clientID = cookie.Value
				}
			}
			if clientID == "" {
				u := uuid.New().String()
				newCookie := new(http.Cookie)
				newCookie.Name = "KameHouse-Client-Id"
				newCookie.Value = u
				newCookie.HttpOnly = true                               // prevent JS access
				newCookie.Expires = time.Now().Add(30 * 24 * time.Hour) // 30 days
				newCookie.Path = "/"
				newCookie.Domain = ""
				newCookie.SameSite = http.SameSiteLaxMode                                                          // Lax: sent with top-level navigations, safe for CSRF
				newCookie.Secure = c.Scheme() == "https" || c.Request().Header.Get("X-Forwarded-Proto") == "https" // only over TLS
				c.SetCookie(newCookie)
				c.Set("KameHouse-Client-Id", u)
			} else {
				c.Set("KameHouse-Client-Id", clientID)
			}
			return next(c)
		}
	})

	e.Use(headMethodMiddleware)

	h := &Handler{
		App: app,
	}
	app.DriveInputURL = h.driveInputURL
	// Abre la caché de bloques y lanza el recuento/recorte inicial en segundo plano
	// antes de la primera reproducción (OpenBlockCache no recorre el disco).
	h.driveBlockCache()

	app.AddOnRefreshAnimeCollectionFunc("ClearLibraryCollectionCache", func() {
		ClearLibraryCollectionCache()
	})

	h.StartPlaybackHeartbeatSubscriber()

	// Health endpoint (no auth required, open CORS)
	e.GET("/api/health", h.HandleHealth)
	e.OPTIONS("/api/health", h.HandleHealth)

	v1 := e.Group("/api/v1")
	// La TV empaquetada (KameHouseTV, src/utils/ws.ts) abre /api/v1/events. No quitar este alias:
	// sin él la TV recibe 404 y reintenta sin fin.
	v1.GET("/events", h.webSocketEventHandler)
	v1.GET("/ws", h.webSocketEventHandler)

	v1.Use(h.OptionalAuthMiddleware)
	v1.Use(h.FeaturesMiddleware)

	imageProxy := &util.ImageProxy{
		CacheDir: filepath.Join(app.Config.Cache.Dir, "images"),
	}
	v1.GET("/image-proxy", imageProxy.ProxyImage)
	// Imágenes de la estantería al disco local (el front las pide por el proxy).
	shelfImageProxy = imageProxy
	h.prewarmShelfImages(8 * time.Second)
	// Fichas de la biblioteca a la caché de Jikan, de a una y en segundo plano (ver anime_metadata_prewarm.go).
	h.prewarmAnimeMetadata(20 * time.Second)
	// Frames que falten (archivos nuevos o una biblioteca recién importada), de a uno y a
	// baja prioridad; los que ya están en disco se saltan sin tocar ffmpeg ni Drive.
	h.warmThumbnailsAfterScan(45 * time.Second)
	v1.GET("/status", h.HandleGetStatus)
	v1.POST("/home/retag", h.HandleRetagEpisodes)
	v1.GET("/log/*", h.HandleGetLogContent)
	v1.GET("/logs/filenames", h.HandleGetLogFilenames)
	v1.DELETE("/logs", h.HandleDeleteLogs)
	v1.GET("/logs/latest", h.HandleGetLatestLogContent)
	v1.GET("/memory/stats", h.HandleGetMemoryStats)
	v1.GET("/memory/profile", h.HandleGetMemoryProfile)
	v1.GET("/memory/goroutine", h.HandleGetGoRoutineProfile)
	v1.GET("/memory/cpu", h.HandleGetCPUProfile)
	v1.POST("/memory/gc", h.HandleForceGC)
	v1.GET("/system/cache/stats", h.HandleGetCacheStats)
	v1.GET("/system/cache/location", h.HandleGetCacheLocation)
	v1.PATCH("/system/cache/location", h.HandleSaveCacheLocation)
	v1.POST("/system/cache/clear", h.HandleClearSystemCache)
	v1.POST("/cache/thumbnails/warm", h.HandleWarmThumbnailCache)
	v1.GET("/notifications", h.HandleGetNotifications)
	if !app.Cloud.Enabled {
		v1.POST("/directory-selector", h.HandleDirectorySelector)
		v1.POST("/shutdown", h.HandleShutdown)
	}
	v1.GET("/lore/dragonball", h.HandleGetDragonballLore)
	v1.GET("/music/scan", h.HandleScanBackgroundMusic)
	v1.GET("/music/stream", h.HandleStreamBackgroundMusic)

	h.RegisterLibraryRoutes(v1)
	h.RegisterStreamingRoutes(v1)
	h.RegisterDriveRoutes(v1)
	h.RegisterSettingsRoutes(v1)
	h.RegisterAuthRoutes(v1)
	h.RegisterLocalRoutes(v1)
	h.RegisterIntelligenceRoutes(v1)
	h.RegisterAdminRoutes(v1)
}

// RegisterIntelligenceRoutes registra las rutas del motor de selección e inteligencia.
func (h *Handler) RegisterIntelligenceRoutes(v1 *echo.Group) {
	intel := v1.Group("/intelligence")
	intel.GET("/chronology", h.HandleGetChronologyProgress)
	intel.POST("/chronology/overrides", h.HandleSaveChronologySpanOverrides)
	intel.GET("/chronology/moment-times", h.HandleGetChronologyMomentTimes)
	intel.POST("/chronology/moment-times", h.HandleSaveChronologyMomentTime)
	intel.GET("/search", h.HandleSemanticSearch)
}

// RegisterAdminRoutes registra las rutas de administración.
func (h *Handler) RegisterAdminRoutes(v1 *echo.Group) {
	admin := v1.Group("/admin")
	admin.GET("/transcode-stats", h.HandleGetTranscodeStats)
	admin.GET("/library-stats", h.HandleGetLibraryStats)
}

func (h *Handler) RespondWithData(c echo.Context, data interface{}) error {
	return c.JSON(200, NewDataResponse(data))
}

func (h *Handler) RespondWithError(c echo.Context, err error) error {
	if code, ok := errorStatusCode(err); ok {
		return c.JSON(code, NewErrorResponse(err))
	}

	// Fallback por texto para errores sin tipo (fmt.Errorf/errors.New sin
	// envolver). Los call-sites específicos deben migrar a RespondWithCodeError.
	msg := ""
	if err != nil {
		msg = strings.ToLower(err.Error())
	}
	switch {
	case strings.Contains(msg, "not found") || strings.Contains(msg, "no such") || strings.Contains(msg, "no rows"):
		return c.JSON(404, NewErrorResponse(err))
	case strings.Contains(msg, "invalid") || strings.Contains(msg, "empty") || strings.Contains(msg, "required") ||
		strings.Contains(msg, "bad request") || strings.Contains(msg, "malformed") || strings.Contains(msg, "too large") ||
		strings.Contains(msg, "not allowed") && strings.Contains(msg, "file"):
		return c.JSON(400, NewErrorResponse(err))
	case strings.Contains(msg, "forbidden") || strings.Contains(msg, "not allowed") || strings.Contains(msg, "blocked"):
		return c.JSON(403, NewErrorResponse(err))
	default:
		return c.JSON(500, NewErrorResponse(err))
	}
}

// errorStatusCode mapea errores tipados (envueltos con %w) a su status HTTP.
// Va antes del matcheo por texto: "no rows" o "invalid" dentro de un mensaje
// ajeno ya no decide el status si el error tiene tipo.
func errorStatusCode(err error) (int, bool) {
	var httpErr *echo.HTTPError
	var ambiguousMediaID *db.AmbiguousMediaIDError
	switch {
	case err == nil:
		return 0, false
	case errors.As(err, &httpErr):
		return httpErr.Code, true
	case errors.As(err, &ambiguousMediaID):
		return http.StatusConflict, true
	case errors.Is(err, gorm.ErrRecordNotFound), errors.Is(err, fs.ErrNotExist):
		return 404, true
	case errors.Is(err, fs.ErrPermission):
		return 403, true
	case errors.Is(err, context.DeadlineExceeded):
		return 504, true
	}
	return 0, false
}

func (h *Handler) RespondWithCodeError(c echo.Context, code int, err error) error {
	return c.JSON(code, NewErrorResponse(err))
}

func (h *Handler) invalidateSettingsCache() {
	ClearLibraryCollectionCache()
}

// apiNoSniffMiddleware impide que el navegador reinterprete las respuestas de la
// API por su contenido. Se limita a /api: los archivos estáticos de la interfaz
// dependen del tipo MIME que Windows toma del registro, y con nosniff un .js
// mal registrado dejaría la app sin cargar.
func apiNoSniffMiddleware(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		if strings.HasPrefix(c.Request().URL.Path, "/api/") {
			c.Response().Header().Set("X-Content-Type-Options", "nosniff")
		}
		return next(c)
	}
}

func headMethodMiddleware(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		if c.Request().Method == http.MethodHead {
			// Execute handler natively first so HEAD handlers or c.File() can respond with headers only
			err := next(c)
			if err != nil && errors.Is(err, echo.ErrMethodNotAllowed) {
				// Fallback to GET handler if HEAD is not explicitly registered on this route
				c.Request().Method = http.MethodGet
				defer func() {
					c.Request().Method = http.MethodHead
				}()
				if getErr := next(c); getErr != nil {
					if errors.Is(getErr, echo.ErrMethodNotAllowed) {
						return c.NoContent(http.StatusOK)
					}
					return getErr
				}
				return nil
			}
			return err
		}
		return next(c)
	}
}
