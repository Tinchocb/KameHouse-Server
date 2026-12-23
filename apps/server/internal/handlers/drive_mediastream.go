package handlers

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/database/models/dto"
	"kamehouse/internal/drive"
	"kamehouse/internal/mediastream"
	"kamehouse/internal/mediastream/cassette"
	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/util"

	"github.com/labstack/echo/v4"
)

// Las fuentes de Google Drive se leen con ffprobe/ffmpeg a través del propio
// servidor (loopback → /api/v1/drive/play, que hace de proxy con Range hacia
// Google). Ese pedido interno no tiene sesión: se autentica con un token aleatorio
// que vive solo en memoria, vale únicamente para /drive/play y solo desde loopback.
const drivePlayPath = "/api/v1/drive/play"

var (
	driveInternalTokenOnce sync.Once
	driveInternalTokenVal  string
	driveLoopbackOnce      sync.Once
)

func driveInternalToken() string {
	driveInternalTokenOnce.Do(func() {
		b := make([]byte, 32)
		if _, err := rand.Read(b); err != nil {
			// Sin entropía no hay token: el acceso interno queda deshabilitado.
			return
		}
		driveInternalTokenVal = hex.EncodeToString(b)
	})
	return driveInternalTokenVal
}

// isDriveInternalRequest valida el token interno de un pedido a /drive/play.
func isDriveInternalRequest(c echo.Context) bool {
	if c.Request().URL.Path != drivePlayPath || !isLoopbackRequest(c) {
		return false
	}
	got := c.QueryParam("internal")
	want := driveInternalToken()
	return got != "" && want != "" && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// driveLoopbackBase devuelve scheme://host:port para llegar al propio servidor.
func (h *Handler) driveLoopbackBase() string {
	cfg := h.App.Config
	scheme := "http"
	if cfg.Server.TLS.Enabled {
		scheme = "https"
	}
	host := cfg.Server.Host
	switch host {
	case "", "0.0.0.0", "::", "[::]":
		host = "127.0.0.1"
	}
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	return fmt.Sprintf("%s://%s:%d", scheme, host, cfg.Server.Port)
}

// configureDriveLoopbackClient hace que el lector de Cues (cassette) confíe en el
// certificado autofirmado del servidor cuando TLS está activo, en vez de
// desactivar la verificación.
func (h *Handler) configureDriveLoopbackClient() {
	driveLoopbackOnce.Do(func() {
		cfg := h.App.Config
		if !cfg.Server.TLS.Enabled || cfg.Server.TLS.CertPath == "" {
			return
		}
		pem, err := os.ReadFile(cfg.Server.TLS.CertPath)
		if err != nil {
			h.App.Logger.Warn().Err(err).Msg("drive: no se pudo leer el certificado TLS para el loopback")
			return
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			h.App.Logger.Warn().Msg("drive: certificado TLS inválido para el loopback")
			return
		}
		cassette.SetLoopbackHTTPClient(&http.Client{
			Timeout: 30 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
			},
		})
	})
}

// driveInternalURL arma la URL de loopback con la que ffprobe/ffmpeg leen el
// archivo de Drive. `ext` le dice al pipeline qué contenedor es (la ruta no la tiene).
func (h *Handler) driveInternalURL(fileID, ext string) string {
	revision, _ := h.refreshDriveRevision(context.Background(), fileID)
	return h.driveInternalURLWithRevision(fileID, ext, revision)
}

func (h *Handler) driveInternalURLWithRevision(fileID, ext, revision string) string {
	h.configureDriveLoopbackClient()
	q := url.Values{}
	q.Set("fileId", fileID)
	q.Set("ext", ext)
	q.Set("internal", driveInternalToken())
	if revision != "" {
		q.Set("revision", revision)
	}
	return h.driveLoopbackBase() + drivePlayPath + "?" + q.Encode()
}

// drivePreloadInFlight deduplica calentamientos concurrentes del mismo fileId.
var drivePreloadInFlight sync.Map // fileID -> struct{}

// preloadDriveDirect calienta en segundo plano (sin bloquear ni arrancar ffmpeg/transcode)
// lo necesario para que Direct Play sobre Drive arranque al instante al pulsar Reproducir:
// revisión/padres (y token OAuth), mediaInfo (ffprobe + bloque 0/Cues en caché de bloques),
// sesión de subtítulos por ventanas y listado de subtítulos externos de la carpeta.
func (h *Handler) preloadDriveDirect(drivePath string) {
	if h.App == nil || h.App.DriveService == nil || !h.App.DriveService.IsEnabled() || h.App.MediastreamRepository == nil {
		return
	}
	if h.App.DriveService.HasRecentAuthFailure() {
		return
	}
	fileID, fileName := parseDrivePath(drivePath)
	if !drive.ValidFileID(fileID) {
		return
	}
	if _, loaded := drivePreloadInFlight.LoadOrStore(fileID, struct{}{}); loaded {
		return
	}
	if !h.App.StartBackground(func() {
		defer drivePreloadInFlight.Delete(fileID)
		defer func() {
			if r := recover(); r != nil {
				h.App.Logger.Warn().Interface("panic", r).Str("fileId", fileID).Msg("drive: panic en preload direct")
			}
		}()

		ctx, cancel := context.WithTimeout(h.App.ShutdownCtx(), 25*time.Second)
		defer cancel()

		ext := strings.ToLower(filepath.Ext(fileName))
		if ext == "" {
			ext = ".mkv"
		}
		f, revision, err := h.refreshDriveFile(ctx, fileID)
		if err != nil {
			h.App.DriveService.NoteAuthError(err)
			return
		}
		parentID := ""
		if f != nil && len(f.Parents) > 0 {
			parentID = f.Parents[0]
		}
		internalURL := h.driveInternalURLWithRevision(fileID, ext, revision)

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = h.App.DriveService.SiblingSubtitleFilesInParent(ctx, fileID, parentID)
		}()

		mi, miErr := h.App.MediastreamRepository.GetMediaInfoContext(ctx, internalURL)
		if miErr == nil && mi != nil {
			h.persistDriveMediaInfo(ctx, drivePath, mi)
			if embedded := extractableSubtitles(mi.Subtitles); len(embedded) > 0 && !h.App.MediastreamRepository.DriveSubtitlesExtracted(drivePath) {
				wctx, wcancel := context.WithTimeout(ctx, 15*time.Second)
				_ = h.App.MediastreamRepository.DriveWindowSupportInfo(wctx, drivePath, embedded)
				wcancel()
			}
		}
		wg.Wait()
	}) {
		drivePreloadInFlight.Delete(fileID)
	}
}

// driveInputURL devuelve lo que ffmpeg/ffprobe abren para una ruta de la biblioteca: las
// gdrive:// pasan por el endpoint interno de loopback; cualquier otra ruta sigue igual.
func (h *Handler) driveInputURL(path string) string {
	if !strings.HasPrefix(path, "gdrive://") {
		return path
	}
	fileID, fileName := parseDrivePath(path)
	ext := strings.ToLower(filepath.Ext(fileName))
	if ext == "" {
		ext = ".mkv"
	}
	return h.driveInternalURL(fileID, ext)
}

// driveAuthExpiredMsg (424, no 401: el 401 hace que la UI redirija a Ajustes) lo reconoce la interfaz (player-orchestrator) para ofrecer reconectar Drive.
const driveAuthExpiredMsg = "google drive authorization expired"

// Sin cuenta conectada no hay token que venza, así que driveAuthExpiredMsg no aplica.
const driveNotConnectedMsg = "Google Drive no está conectado. Conéctalo en Ajustes → Biblioteca → Google Drive."

// parseDrivePath separa "gdrive://<fileId>/<ruta relativa>" en id y nombre.
func parseDrivePath(p string) (fileID, fileName string) {
	clean := strings.TrimPrefix(p, "gdrive://")
	parts := strings.Split(clean, "/")
	fileName = "stream.mkv"
	if len(parts) > 0 {
		fileID = parts[0]
	}
	if len(parts) > 1 && parts[len(parts)-1] != "" {
		fileName = parts[len(parts)-1]
	}
	return fileID, fileName
}

// publicDriveContainer adapta un container construido sobre la URL interna para
// devolverlo al cliente: no expone la URL con el token interno y quita subtítulos
// y fuentes embebidos, que en Drive solo se exponen una vez extraídos
// (addDriveEmbeddedSubtitles): extraerlos requiere bajar el archivo entero.
func publicDriveContainer(mc *mediastream.MediaContainer, drivePath, publicURL string) *mediastream.MediaContainer {
	out := *mc
	out.Filepath = drivePath
	if out.StreamType == mediastream.StreamTypeDirect {
		out.StreamURL = publicURL
	}
	if mc.MediaInfo != nil {
		mi := *mc.MediaInfo
		mi.Path = drivePath
		mi.Subtitles = nil
		mi.Fonts = nil
		out.MediaInfo = &mi
	}
	return &out
}

// requestDriveMediaContainer resuelve la reproducción de un archivo de Google Drive.
//   - Direct: el navegador lee /drive/play; ffprobe (vía loopback, cacheado) aporta
//     las pistas de audio y capítulos reales para el menú del reproductor.
//   - Transcode: el transcoder usa la URL de loopback como entrada, lo que permite
//     cambiar de pista de audio (el navegador no puede hacerlo en un MKV directo).
func (h *Handler) requestDriveMediaContainer(c echo.Context, drivePath string, streamType mediastream.StreamType, clientID string, force bool, caps *mediastream.ClientCapabilities, steps *requestSteps) error {
	fileID, fileName := parseDrivePath(drivePath)
	if fileID == "" {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("invalid gdrive path"))
	}

	// Sin cuenta conectada (o sin carpeta): ni el token existe, así que AuthExpired no lo
	// ve y la reproducción moría en ffprobe con "exit status 1" sin ninguna pista.
	if h.App.DriveService == nil || !h.App.DriveService.IsEnabled() {
		return h.RespondWithCodeError(c, http.StatusFailedDependency, errors.New(driveNotConnectedMsg))
	}

	// Si hace poco Google rechazó el token, fallar de inmediato (0 ms) sin llamar a la red.
	// Si no, refreshDriveFile abajo ya llama a /files/{id} con el mismo token OAuth y
	// captura invalid_grant en ese único viaje — evitamos un /userinfo extra en el arranque.
	if h.App.DriveService.HasRecentAuthFailure() {
		return h.RespondWithCodeError(c, http.StatusFailedDependency, errors.New(driveAuthExpiredMsg))
	}

	ext := strings.ToLower(filepath.Ext(fileName))
	if ext == "" {
		ext = ".mkv"
	}
	driveFile, revision, revisionErr := h.refreshDriveFile(c.Request().Context(), fileID)
	steps.done("drive_metadata")
	if revisionErr != nil {
		if (h.App.DriveService != nil && h.App.DriveService.NoteAuthError(revisionErr)) || drive.IsDriveAuthFailure(revisionErr.Error()) {
			return h.RespondWithCodeError(c, http.StatusFailedDependency, errors.New(driveAuthExpiredMsg))
		}
		return h.RespondWithCodeError(c, http.StatusBadGateway, errors.New("could not verify the current Drive file revision"))
	}
	parentID := ""
	if driveFile != nil && len(driveFile.Parents) > 0 {
		parentID = driveFile.Parents[0]
	}
	publicURL := drivePlayPath + "?fileId=" + url.QueryEscape(fileID) + "&revision=" + revision
	internalURL := h.driveInternalURLWithRevision(fileID, ext, revision)
	repo := h.App.MediastreamRepository

	// Solo original: un pedido de transcode u optimized (fallback, cambio de pista) se sirve directo.
	if (streamType == mediastream.StreamTypeTranscode || streamType == mediastream.StreamTypeOptimized) && repo.DirectPlayOnly() {
		streamType = mediastream.StreamTypeDirect
	}

	if streamType == mediastream.StreamTypeTranscode || streamType == mediastream.StreamTypeOptimized {
		return h.respondDriveTranscode(c, drivePath, publicURL, internalURL, fileID, fileName, parentID, clientID, force, caps, steps)
	}

	mediaInfo, err := repo.GetMediaInfoContext(c.Request().Context(), internalURL)
	steps.done("ffprobe")
	if err != nil {
		// Si falló ffprobe (p. ej. revisión en caché mientras el token recién venció),
		// verificar ahora si la causa real es autorización expirada para devolver 424.
		authCtx, cancelAuth := context.WithTimeout(c.Request().Context(), 5*time.Second)
		expired := h.App.DriveService.AuthExpired(authCtx)
		cancelAuth()
		if expired {
			return h.RespondWithCodeError(c, http.StatusFailedDependency, errors.New(driveAuthExpiredMsg))
		}
		// API metadata (including legacy assumed H.264) cannot establish codec
		// compatibility. Only the explicit direct-only policy permits raw playback
		// without a successful probe; automatic playback must report the failure.
		h.App.Logger.Warn().Err(err).Str("fileId", fileID).Msg("drive: no se pudo leer la media info")
		if !repo.DirectPlayOnly() {
			return h.RespondWithCodeError(c, http.StatusBadGateway, errors.New("No se pudo analizar el archivo de Google Drive. Intentá reproducirlo de nuevo."))
		}
		mediaInfo = &videofile.MediaInfo{Extension: strings.TrimPrefix(ext, ".")}
	} else {
		h.persistDriveMediaInfo(c.Request().Context(), drivePath, mediaInfo)
	}
	steps.done("persist_info")

	// Igual que en las rutas locales: directo solo si este cliente decodifica el archivo; si no, transcode.
	// Antes Drive servia siempre directo, sin mirar codecs ni capacidades (audio AC-3 mudo, mkv no soportado).
	if repo.ResolveClientStreamType(mediastream.StreamTypeDirect, mediaInfo, caps) == mediastream.StreamTypeTranscode {
		return h.respondDriveTranscode(c, drivePath, publicURL, internalURL, fileID, fileName, parentID, clientID, force, caps, steps)
	}

	mc := &mediastream.MediaContainer{
		Filepath:   drivePath,
		Hash:       util.CreateMD5(drivePath + "|" + revision),
		StreamType: mediastream.StreamTypeDirect,
		StreamURL:  publicURL,
		MediaInfo:  mediaInfo,
	}
	out := publicDriveContainer(mc, drivePath, publicURL)
	h.populateDriveSubtitles(c.Request().Context(), out, mc.MediaInfo, drivePath, fileID, fileName, parentID, steps)
	steps.done("subtitles")
	h.signStreamURL(out)
	return h.RespondWithData(c, out)
}

// respondDriveTranscode sirve un archivo de Drive en transcode (HLS). Los errores tipados del
// transcoder salen con su codigo HTTP: 409 si la transcodificacion esta desactivada, 503 si no arranca.
func (h *Handler) respondDriveTranscode(c echo.Context, drivePath, publicURL, internalURL, fileID, fileName, parentID, clientID string, force bool, caps *mediastream.ClientCapabilities, steps *requestSteps) error {
	mc, err := h.App.MediastreamRepository.RequestTranscodeStream(internalURL, clientID, force, caps)
	if err != nil {
		if errors.Is(err, mediastream.ErrTranscodeDisabled) || errors.Is(err, mediastream.ErrDirectOnly) {
			return h.RespondWithCodeError(c, http.StatusConflict, err)
		}
		return h.RespondWithError(c, err)
	}
	h.persistDriveMediaInfo(c.Request().Context(), drivePath, mc.MediaInfo)
	steps.done("transcoder")
	out := publicDriveContainer(mc, drivePath, publicURL)
	h.populateDriveSubtitles(c.Request().Context(), out, mc.MediaInfo, drivePath, fileID, fileName, parentID, steps)
	steps.done("subtitles")
	h.signStreamURL(out)
	return h.RespondWithData(c, out)
}

// populateDriveSubtitles prepara en paralelo los subtítulos embebidos (apertura de Cues/fuentes
// por ventanas) y los externos de la misma carpeta de Drive, evitando sumar ambas latencias
// antes de devolver streamUrl al reproductor.
func (h *Handler) populateDriveSubtitles(ctx context.Context, out *mediastream.MediaContainer, src *videofile.MediaInfo, drivePath, fileID, fileName, parentID string, steps *requestSteps) {
	if out == nil || out.MediaInfo == nil {
		return
	}
	var (
		externalSubs []videofile.Subtitle
		externalTook time.Duration
		wg           sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		start := time.Now()
		externalSubs = h.collectDriveExternalSubtitles(ctx, drivePath, fileID, fileName, parentID)
		externalTook = time.Since(start)
	}()

	start := time.Now()
	h.addDriveEmbeddedSubtitles(ctx, out, src, drivePath)
	steps.took("subtitles_embedded", time.Since(start))
	wg.Wait()
	steps.took("subtitles_external", externalTook)
	out.MediaInfo.Subtitles = appendExternalSubtitles(out.MediaInfo.Subtitles, externalSubs)
}

func (h *Handler) persistDriveMediaInfo(ctx context.Context, drivePath string, info *videofile.MediaInfo) {
	if h.App == nil || h.App.Database == nil {
		return
	}
	var file models.LocalFile
	if err := h.App.Database.Gorm().WithContext(ctx).Select("id, technical_info").
		Where("path = ?", drivePath).First(&file).Error; err != nil {
		return
	}
	var previous *dto.FileTechnicalInfo
	_ = json.Unmarshal(file.TechnicalInfo, &previous)
	h.persistDriveTechnicalInfo(file.ID, previous, info)
}

// persistDriveTechnicalInfo replaces assumed codecs with real probe results.
// Work on a copy: callers may retain the previous technical-info snapshot.
func (h *Handler) persistDriveTechnicalInfo(localFileID uint, previous *dto.FileTechnicalInfo, info *videofile.MediaInfo) {
	if info == nil || info.Video == nil || info.Video.Codec == "" {
		return
	}
	techInfo := dto.FileTechnicalInfo{}
	if previous != nil {
		techInfo = *previous
	}
	techInfo.ProbeVerified = true
	techInfo.VideoStream = &dto.VideoStreamInfo{
		Codec: info.Video.Codec, Width: int(info.Video.Width), Height: int(info.Video.Height),
	}
	if info.Size > 0 {
		techInfo.Size = int64(info.Size)
	}
	if info.Duration > 0 {
		techInfo.Duration = time.Duration(float64(info.Duration) * float64(time.Second))
	}
	if info.Container != nil {
		techInfo.Format = *info.Container
	}
	streams := make([]*dto.AudioStreamInfo, 0, len(info.Audios))
	for _, a := range info.Audios {
		s := &dto.AudioStreamInfo{Codec: a.Codec}
		if a.Language != nil {
			s.Language = *a.Language
		}
		if a.Title != nil {
			s.Title = *a.Title
		}
		streams = append(streams, s)
	}
	techInfo.AudioStreams = streams
	raw, err := json.Marshal(&techInfo)
	if err != nil {
		return
	}
	old, _ := json.Marshal(previous)
	if bytes.Equal(raw, old) {
		return
	}
	if err := h.App.Database.Gorm().Model(&models.LocalFile{}).
		Where("id = ?", localFileID).
		Update("technical_info", raw).Error; err != nil {
		h.App.Logger.Warn().Err(err).Uint("localFileId", localFileID).Msg("drive: no se pudieron guardar los datos técnicos")
		return
	}
	db.InvalidateLocalFilesCache(h.App.Database)
}
