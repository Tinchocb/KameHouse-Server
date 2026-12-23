package handlers

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"kamehouse/internal/core"

	"github.com/labstack/echo/v4"
	"github.com/rs/zerolog"
)

const cloudTestPublicOrigin = "https://kamehouse.duckdns.org"

// cloudTestHandler arma un Handler con el modo nube encendido o apagado y un logger silencioso.
func cloudTestHandler(cloud bool) *Handler {
	nop := zerolog.Nop()
	app := &core.App{CoreServices: core.CoreServices{Logger: &nop}}
	app.Cloud = core.CloudSettings{Enabled: cloud, PublicURL: cloudTestPublicOrigin}
	return &Handler{App: app}
}

func TestCloudCrossOriginGuardIgnoresLoopbackTrust(t *testing.T) {
	cases := []struct {
		name    string
		trust   bool
		allowed []string
		origin  string
		host    string
		remote  string
		want    int
	}{
		{"nube: origen loopback desde socket loopback se rechaza", false, nil, "http://localhost:5173", "kamehouse.duckdns.org", "127.0.0.1:5000", http.StatusForbidden},
		{"local: el mismo pedido sigue siendo de confianza", true, nil, "http://localhost:5173", "127.0.0.1:43211", "127.0.0.1:5000", http.StatusOK},
		{"nube: el origen público de la lista escribe desde el proxy", false, []string{cloudTestPublicOrigin}, cloudTestPublicOrigin, "kamehouse.duckdns.org", "172.28.0.2:5000", http.StatusOK},
		{"nube: Origin null (iframe sandbox) se rechaza aunque venga por el proxy", false, []string{cloudTestPublicOrigin, "http://tauri.localhost"}, "null", "kamehouse.duckdns.org", "172.28.0.2:5000", http.StatusForbidden},
		{"nube: Origin file:// desde IP privada se rechaza sin trustLoopback", false, []string{cloudTestPublicOrigin, "http://tauri.localhost"}, "file://", "192.168.1.5:43211", "192.168.1.9:5000", http.StatusForbidden},
	}
	e := echo.New()
	e.HTTPErrorHandler = CustomHTTPErrorHandler
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			guard := crossOriginWriteGuardFor(tc.allowed, tc.trust)(func(c echo.Context) error {
				return c.String(http.StatusOK, "OK")
			})
			req := httptest.NewRequest(http.MethodPost, "/api/v1/status", nil)
			req.Host = tc.host
			req.RemoteAddr = tc.remote
			req.Header.Set("Origin", tc.origin)
			rec := httptest.NewRecorder()
			c := e.NewContext(req, rec)
			if err := guard(c); err != nil {
				e.HTTPErrorHandler(err, c)
			}
			if rec.Code != tc.want {
				t.Fatalf("esperaba %d, obtuve %d", tc.want, rec.Code)
			}
		})
	}
}

func TestCloudResolvedConfigBlocksOpaqueOriginsInGuardAndWebSocket(t *testing.T) {
	for _, k := range []string{
		"KAMEHOUSE_MODE", "KAMEHOUSE_PUBLIC_URL", "KAMEHOUSE_TRUSTED_PROXIES", "KAMEHOUSE_DATA_DIR",
		"KAMEHOUSE_ENV", "KAMEHOUSE_CORS_ALLOWED_ORIGINS", "KAMEHOUSE_DEV_CORS_ORIGINS", "KAMEHOUSE_ALLOW_LAN", "KAMEHOUSE_SECRET_KEY",
	} {
		t.Setenv(k, "")
	}
	dataDir := t.TempDir()
	t.Setenv("KAMEHOUSE_MODE", "cloud")
	t.Setenv("KAMEHOUSE_PUBLIC_URL", cloudTestPublicOrigin)
	t.Setenv("KAMEHOUSE_TRUSTED_PROXIES", "172.28.0.0/16")
	t.Setenv("KAMEHOUSE_DATA_DIR", dataDir)
	t.Setenv("KAMEHOUSE_SECRET_KEY", strings.Repeat("A", 43)+"=")

	nop := zerolog.Nop()
	cfg, _, err := core.NewConfig(&core.ConfigOptions{
		Flags: core.KameHouseFlags{DataDir: dataDir, Password: "clave-larga-nube-123"},
	}, &nop)
	if err != nil {
		t.Fatal(err)
	}

	h := &Handler{App: &core.App{
		CoreServices: core.CoreServices{Config: cfg, Logger: &nop},
		Cloud:        core.CloudSettings{Enabled: true, PublicURL: cloudTestPublicOrigin},
	}}
	e := echo.New()
	e.HTTPErrorHandler = CustomHTTPErrorHandler
	guard := crossOriginWriteGuardFor(cfg.Server.CorsOrigins, !h.App.Cloud.Enabled)(func(c echo.Context) error {
		return c.NoContent(http.StatusOK)
	})

	for _, opaque := range []string{"null", "file://", "file:///app/index.html"} {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/status", nil)
		req.Host = "kamehouse.duckdns.org"
		req.RemoteAddr = "172.28.0.2:5000"
		req.Header.Set("Origin", opaque)
		rec := httptest.NewRecorder()
		c := e.NewContext(req, rec)
		if err := guard(c); err != nil {
			e.HTTPErrorHandler(err, c)
		}
		if rec.Code != http.StatusForbidden {
			t.Fatalf("modo nube con contraseña debe bloquear escritura con Origin %q: got %d, origins=%v", opaque, rec.Code, cfg.Server.CorsOrigins)
		}
		if h.isAllowedWebSocketOrigin(req) {
			t.Fatalf("modo nube con contraseña debe bloquear WebSocket con Origin %q", opaque)
		}
	}
}

// Detrás de un proxy local todas las peticiones llegan desde loopback: en modo nube esa
// conexión no debe quedar exenta del límite de peticiones.
func TestCloudRateLimitHasNoLoopbackExemption(t *testing.T) {
	const remote = "[::1]:5000"
	e := echo.New()
	e.IPExtractor = echo.ExtractIPDirect()
	ok := func(c echo.Context) error { return c.NoContent(http.StatusOK) }

	isolateRateLimitIPs(t, "::1")
	local := rateLimitFor(true)(ok)
	for i := 0; i < apiRateBurst+100; i++ {
		if code := doLimited(e, local, "/api/v1/status", remote); code != http.StatusOK {
			t.Fatalf("modo local: la petición %d de loopback recibió %d", i+1, code)
		}
	}

	isolateRateLimitIPs(t, "::1")
	cloud := rateLimitFor(false)(ok)
	limited := 0
	for i := 0; i < apiRateBurst+100; i++ {
		if doLimited(e, cloud, "/api/v1/status", remote) == http.StatusTooManyRequests {
			limited++
		}
	}
	if limited == 0 {
		t.Fatal("modo nube: el loopback sigue exento del límite de peticiones")
	}
}

// Shutdown, selector de carpetas e instalación de ffmpeg son de escritorio: en modo nube no
// responden.
func TestCloudDisablesDesktopOnlyHandlers(t *testing.T) {
	h := cloudTestHandler(true)
	e := echo.New()
	e.HTTPErrorHandler = CustomHTTPErrorHandler
	handlers := map[string]echo.HandlerFunc{
		"shutdown":           h.HandleShutdown,
		"directory-selector": h.HandleDirectorySelector,
		"ffmpeg install":     h.HandleInstallFFmpeg,
	}
	for name, fn := range handlers {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"input":"/"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		c := e.NewContext(req, rec)
		if err := fn(c); err != nil {
			e.HTTPErrorHandler(err, c)
		}
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s en modo nube: esperaba 404, obtuve %d", name, rec.Code)
		}
	}
}

// En modo nube el redirect de Drive sale de KAMEHOUSE_PUBLIC_URL, no de la petición.
func TestDriveRedirectURIInCloudIgnoresRequestHost(t *testing.T) {
	e := echo.New()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/drive/auth-url", nil)
	req.Host = "evil.example"
	req.Header.Set("X-Forwarded-Proto", "http")
	c := e.NewContext(req, httptest.NewRecorder())

	if got := cloudTestHandler(true).driveRedirectURI(c, "https://evil.example/callback"); got != cloudTestPublicOrigin+"/api/v1/drive/callback" {
		t.Fatalf("en la nube la URI debe ser la pública, obtuve %q", got)
	}
	local := cloudTestHandler(false)
	if got := local.driveRedirectURI(c, "https://pedida.example/cb"); got != "https://pedida.example/cb" {
		t.Fatalf("fuera de la nube se respeta la URI pedida, obtuve %q", got)
	}
	if got := local.driveRedirectURI(c, ""); got != "http://evil.example/api/v1/drive/callback" {
		t.Fatalf("fuera de la nube sin URI pedida se deduce de la petición, obtuve %q", got)
	}
}

// Un cliente de loopback solo puede explorar cualquier carpeta fuera de la nube; en modo nube
// solo llega a la carpeta de música compartida.
func TestCloudMusicDirectoryDoesNotTrustLoopback(t *testing.T) {
	dir := t.TempDir()
	e := echo.New()
	newCtx := func() echo.Context {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/music/scan", nil)
		req.RemoteAddr = "127.0.0.1:5000"
		return e.NewContext(req, httptest.NewRecorder())
	}

	if _, err := cloudTestHandler(false).authorizeMusicDirectory(newCtx(), dir); err != nil {
		t.Fatalf("modo local: el loopback debe poder explorar la carpeta: %v", err)
	}
	_, err := cloudTestHandler(true).authorizeMusicDirectory(newCtx(), dir)
	he, ok := err.(*echo.HTTPError)
	if !ok || he.Code != http.StatusForbidden {
		t.Fatalf("modo nube: esperaba 403 para el loopback, obtuve %v", err)
	}
}
