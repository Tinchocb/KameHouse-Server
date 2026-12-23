package handlers

import (
	"context"
	"errors"
	"fmt"
	"kamehouse/internal/api/jikan"
	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/database/models/dto"
	"kamehouse/internal/events"
	"kamehouse/internal/mediastream"
	"kamehouse/internal/util"
	"kamehouse/internal/util/ffmpegutil"
	"kamehouse/internal/util/resourcebudget"
	"kamehouse/internal/util/result"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	"golang.org/x/sync/singleflight"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	skipTimesCache    = result.NewBoundedCache[int, []models.EpisodeSkipTime](1000)
	skipTimesCacheTTL = 5 * time.Minute
)

var jikanSingleFlight singleflight.Group

// HandleRequestMediastreamMediaContainer requests a media stream container.
//
//	@summary request media stream.
//	@desc This requests a media stream and returns the media container to start the playback.
//	@returns mediastream.MediaContainer
//	@route /api/v1/mediastream/request [POST]
func (h *Handler) HandleRequestMediastreamMediaContainer(c echo.Context) error {

	type body struct {
		Path             string                 `json:"path"`             // The path of the file.
		StreamType       mediastream.StreamType `json:"streamType"`       // The type of stream to request.
		AudioStreamIndex int                    `json:"audioStreamIndex"` // The audio stream index to use. (unused)
		ClientID         string                 `json:"clientID"`         // The session id
		Force            bool                   `json:"force"`            // Force transcoder init even if TranscodeEnabled=false (explicit user action, e.g. switching audio track during direct play).
		// Codecs the client can decode natively (probed via canPlayType/MediaSource).
		// Omitted/null falls back to static Chromium-based assumptions.
		ClientCapabilities *mediastream.ClientCapabilities `json:"clientCapabilities"`
	}

	var b body
	if err := c.Bind(&b); err != nil {
		return h.RespondWithError(c, err)
	}

	if b.Path == "" {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("path parameter is required"))
	}
	if strings.HasPrefix(b.Path, "http://") || strings.HasPrefix(b.Path, "https://") {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("remote URLs are not allowed for local playback"))
	}

	// Completar la preferencia de audio desde la base si el cliente no la envió, para
	// que el servidor decida Direct Play sobre la pista que realmente escuchará el usuario
	// (p. ej. Super Hero con FLAC latino o Daima con FLAC japonés). Solo cuando caps != nil:
	// nil se reserva a clientes legacy y cambios forzados a HLS.
	// Si la petición resulta lenta, el log dice cuánto tardó cada paso (ver requestSteps).
	steps := newRequestSteps()
	defer steps.logIfSlow(c.Request().Context(), h.App.Logger, "mediastream: petición de reproducción lenta", b.Path)
	effectiveCaps := h.enrichCapsWithAudioPreference(c.Request().Context(), b.Path, b.ClientCapabilities)
	steps.done("audio_pref")

	if strings.HasPrefix(b.Path, "gdrive://") {
		resourcebudget.Shared.NotePlayback()
		return h.requestDriveMediaContainer(c, b.Path, b.StreamType, b.ClientID, b.Force, effectiveCaps, steps)
	}

	// Prevent path traversal: ensure the file is within configured library directories
	// (antes que el Stat: un 404 vs 403 delataría qué rutas existen fuera de la biblioteca).
	// Deny-by-default: si no hay librerías o falla la DB, denegar (antes fail-open).
	libPaths, libErr := h.App.Database.GetAllLibraryPathsFromSettings()
	if libErr != nil || len(libPaths) == 0 {
		return h.RespondWithCodeError(c, http.StatusServiceUnavailable, errors.New("library not available"))
	}
	allowed := false
	for _, lp := range libPaths {
		if util.IsFileUnderDir(lp, b.Path) {
			allowed = true
			break
		}
	}
	if !allowed {
		return h.RespondWithCodeError(c, http.StatusForbidden, errors.New("access denied: file is not within configured library folders"))
	}
	if _, err := os.Stat(b.Path); os.IsNotExist(err) {
		return h.RespondWithCodeError(c, http.StatusNotFound, errors.New("media file not found"))
	}
	steps.done("library_check")

	var mediaContainer *mediastream.MediaContainer
	resourcebudget.Shared.NotePlayback()
	var err error

	switch b.StreamType {
	case mediastream.StreamTypeDirect:
		mediaContainer, err = h.App.MediastreamRepository.RequestDirectPlay(b.Path, b.ClientID, effectiveCaps)
	case mediastream.StreamTypeTranscode:
		if h.App.MediastreamRepository.DirectPlayOnly() {
			// Solo directo: el pedido de transcode se sirve directo; el encoder nunca arranca.
			mediaContainer, err = h.App.MediastreamRepository.RequestDirectPlay(b.Path, b.ClientID, effectiveCaps)
		} else {
			mediaContainer, err = h.App.MediastreamRepository.RequestTranscodeStream(b.Path, b.ClientID, b.Force, effectiveCaps)
		}
	case mediastream.StreamTypeOptimized:
		if h.App.MediastreamRepository.DirectPlayOnly() {
			// Solo original: optimized (HLS pre-transcodificado) tampoco se sirve; se queda en directo.
			mediaContainer, err = h.App.MediastreamRepository.RequestDirectPlay(b.Path, b.ClientID, effectiveCaps)
		} else {
			mediaContainer, err = h.App.MediastreamRepository.RequestOptimizedStream(b.Path, b.ClientID)
		}
	default:
		err = fmt.Errorf("stream type %s not implemented", b.StreamType)
	}
	steps.done("stream")
	if err != nil {
		// Errores tipados del transcoder: el cliente los distingue por código, no por el texto
		if errors.Is(err, mediastream.ErrTranscodeDisabled) || errors.Is(err, mediastream.ErrDirectOnly) {
			return h.RespondWithCodeError(c, http.StatusConflict, err)
		}
		return h.RespondWithError(c, err)
	}

	// Copia con los subtítulos externos (archivos .srt/.ass junto al video) sumados.
	mediaContainer = h.withExternalSubtitles(mediaContainer, b.Path)
	steps.done("external_subtitles")
	h.signStreamURL(mediaContainer)
	return h.RespondWithData(c, mediaContainer)
}

func (h *Handler) enrichCapsWithAudioPreference(ctx context.Context, path string, caps *mediastream.ClientCapabilities) *mediastream.ClientCapabilities {
	if caps == nil || caps.PreferredAudioProfile != "" || caps.PreferredAudioLang != "" || h.App == nil || h.App.Database == nil {
		return caps
	}
	profile := ""
	var lf models.LocalFile
	if err := h.App.Database.Gorm().WithContext(ctx).Select("library_media_id, media_id").Where("path = ?", path).First(&lf).Error; err == nil {
		mediaID := int(lf.LibraryMediaId)
		if mediaID == 0 {
			mediaID = lf.MediaID
		}
		if mediaID > 0 {
			var pref models.MediaAudioPreference
			if err := h.App.Database.Gorm().WithContext(ctx).Where("media_id = ?", mediaID).First(&pref).Error; err == nil && pref.AudioProfile != "" && pref.AudioProfile != "auto" {
				profile = pref.AudioProfile
			}
		}
	}
	if profile == "" {
		if settings, err := h.App.Database.GetSettings(); err == nil && settings != nil {
			profile = settings.Library.PreferredAudioProfile
		}
	}
	if profile == "" || profile == "auto" {
		return caps
	}
	cp := *caps
	cp.PreferredAudioProfile = profile
	return &cp
}

func (h *Handler) signStreamURL(mediaContainer *mediastream.MediaContainer) {
	if mediaContainer != nil && h.App.Config != nil && h.App.Config.Server.Password != "" {
		// A native player cannot renew headers while following HLS child URLs.
		hmacAuth := h.App.GetServerPasswordHMACAuth()
		if token, tokenErr := hmacAuth.GenerateTokenWithTTL("*", playbackSessionTTL); tokenErr == nil {
			sep := "?"
			if strings.Contains(mediaContainer.StreamURL, "?") {
				sep = "&"
			}
			mediaContainer.StreamURL += sep + "token=" + token
		}
	}
}

// HandlePreloadMediastreamMediaContainer preloads a media stream for playback.
//
//	@summary preloads media stream for playback.
//	@desc This preloads a media stream by extracting the media information and attachments.
//	@returns bool
//	@route /api/v1/mediastream/preload [POST]
func (h *Handler) HandlePreloadMediastreamMediaContainer(c echo.Context) error {

	type body struct {
		Path               string                 `json:"path"`               // The path of the file.
		StreamType         mediastream.StreamType `json:"streamType"`         // The type of stream to request.
		AudioStreamIndex   int                    `json:"audioStreamIndex"`   // The audio stream index to use.
		PreferredAudioLang string                 `json:"preferredAudioLang"` // The preferred audio language.
		// Only prepare the transcode session (media info + keyframes) of the file
		// being played, without encoding or queueing a pre-transcode.
		WarmOnly bool `json:"warmOnly"`
	}

	var b body
	if err := c.Bind(&b); err != nil {
		return h.RespondWithError(c, err)
	}

	if b.Path == "" {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("path parameter is required"))
	}
	if strings.HasPrefix(b.Path, "http://") || strings.HasPrefix(b.Path, "https://") {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("remote URLs are not allowed for local playback"))
	}
	if strings.HasPrefix(b.Path, "gdrive://") {
		// En Direct Play (preload de ficha/hover) calentamos en segundo plano solo metadatos,
		// cabecera/Cues en la caché de bloques y subtítulos — nunca arrancamos el encoder.
		if !b.WarmOnly && b.StreamType == mediastream.StreamTypeDirect {
			h.preloadDriveDirect(b.Path)
		}
		return h.RespondWithData(c, true)
	}
	// Prevent path traversal: ensure the file is within configured library directories
	// (antes que el Stat, para no delatar qué rutas existen fuera de la biblioteca).
	libPaths, libErr := h.App.Database.GetAllLibraryPathsFromSettings()
	if libErr != nil || len(libPaths) == 0 {
		return h.RespondWithCodeError(c, http.StatusServiceUnavailable, errors.New("library not available"))
	}
	allowed := false
	for _, lp := range libPaths {
		if util.IsFileUnderDir(lp, b.Path) {
			allowed = true
			break
		}
	}
	if !allowed {
		return h.RespondWithCodeError(c, http.StatusForbidden, errors.New("access denied: file is not within configured library folders"))
	}
	if _, err := os.Stat(b.Path); os.IsNotExist(err) {
		return h.RespondWithCodeError(c, http.StatusNotFound, errors.New("media file not found"))
	}

	if b.WarmOnly {
		if err := h.App.MediastreamRepository.WarmTranscodeSession(b.Path); err != nil {
			return h.RespondWithError(c, err)
		}
		return h.RespondWithData(c, true)
	}

	var err error

	switch b.StreamType {
	case mediastream.StreamTypeTranscode:
		err = h.App.MediastreamRepository.RequestPreloadTranscodeStream(b.Path, b.PreferredAudioLang)
	case mediastream.StreamTypeDirect:
		err = h.App.MediastreamRepository.RequestPreloadDirectPlay(b.Path)
	case mediastream.StreamTypeOptimized:
		// Solo original: el preload optimized podría encolar una pre-transcodificación.
		if !h.App.MediastreamRepository.DirectPlayOnly() {
			err = h.App.MediastreamRepository.RequestPreloadOptimizedStream(b.Path)
		}
	default:
		err = fmt.Errorf("stream type %s not implemented", b.StreamType)
	}
	if err != nil {
		return h.RespondWithError(c, err)
	}

	return h.RespondWithData(c, true)
}

func (h *Handler) HandleMediastreamGetSubtitles(c echo.Context) error {
	c.Response().Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	c.Response().Header().Set("Pragma", "no-cache")
	c.Response().Header().Set("Expires", "0")
	return h.App.MediastreamRepository.ServeEchoExtractedSubtitles(c)
}

func (h *Handler) HandleMediastreamGetPGSEvents(c echo.Context) error {
	c.Response().Header().Set("Cache-Control", "public, max-age=86400")
	return h.App.MediastreamRepository.ServeEchoParsedPGS(c)
}

func (h *Handler) HandleMediastreamGetAttachments(c echo.Context) error {
	// tell the client not to cache the response
	c.Response().Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	c.Response().Header().Set("Pragma", "no-cache")
	c.Response().Header().Set("Expires", "0")
	return h.App.MediastreamRepository.ServeEchoExtractedAttachments(c)
}

// getClientID resolves the client ID from query param, header, or context cookie.
func (h *Handler) getClientID(c echo.Context) string {
	client := c.QueryParam("clientID")
	if client != "" {
		return client
	}
	client = c.QueryParam("clientId")
	if client != "" {
		return client
	}
	if val := c.Get("KameHouse-Client-Id"); val != nil {
		if id, ok := val.(string); ok && id != "" {
			return id
		}
	}
	return "1"
}

//
// Direct
//

func (h *Handler) HandleMediastreamDirectPlay(c echo.Context) error {
	client := h.getClientID(c)
	return h.App.MediastreamRepository.ServeEchoDirectPlay(c, client)
}

//
// Transcode
//

func (h *Handler) HandleMediastreamTranscode(c echo.Context) error {
	client := h.getClientID(c)
	return h.App.MediastreamRepository.ServeEchoTranscodeStream(c, client)
}

// HandleMediastreamShutdownTranscodeStream shuts down the transcode stream.
//
//	@summary shuts down the transcode stream.
//	@desc This requests the transcoder to shut down. It should be called when unmounting the player (playback is no longer needed).
//	@desc This will also send an events.MediastreamShutdownStream event.
//	@desc It will not return any error and is safe to call multiple times.
//	@returns bool
//	@route /api/v1/mediastream/shutdown-transcode [POST]
func (h *Handler) HandleMediastreamShutdownTranscodeStream(c echo.Context) error {
	client := h.getClientID(c)
	// El reproductor manda su clientId en el body; sin leerlo se soltaba la cookie del navegador
	// y el contenedor del reproductor quedaba bindeado hasta que expirara.
	var body struct {
		ClientID string `json:"clientId"`
	}
	if err := c.Bind(&body); err == nil && body.ClientID != "" {
		client = body.ClientID
	}
	h.App.MediastreamRepository.ShutdownTranscodeStream(client)
	return h.RespondWithData(c, true)
}

//
// Serve file
//

func (h *Handler) HandleMediastreamServeOptimizedStatic(c echo.Context) error {
	client := h.getClientID(c)
	return h.App.MediastreamRepository.ServeEchoOptimizedStream(c, client)
}

// HandleGetEpisodeSkipTimes returns the custom/saved skip times for a given episode.
//
//	@summary get episode skip times.
//	@desc This gets the saved skip times (OP/ED) for a specific episode of a series.
//	@returns models.EpisodeSkipTime
//	@route /api/v1/mediastream/skip-times [GET]
func (h *Handler) HandleGetEpisodeSkipTimes(c echo.Context) error {
	mediaIdStr := c.QueryParam("mediaId")
	malIdStr := c.QueryParam("malId")
	episodeNumStr := c.QueryParam("episodeNumber")

	var mediaId, malId, episodeNum int
	if mediaIdStr != "" {
		if v, err := strconv.Atoi(mediaIdStr); err == nil && v > 0 {
			mediaId = v
		}
	}
	if malIdStr != "" {
		if v, err := strconv.Atoi(malIdStr); err == nil && v > 0 {
			malId = v
		}
	}
	if episodeNumStr != "" {
		if v, err := strconv.Atoi(episodeNumStr); err == nil && v > 0 {
			episodeNum = v
		}
	}

	// Resolve mediaId if malId is provided instead
	if mediaId == 0 && malId > 0 {
		var err error
		mediaId, err = db.ResolvePublicMediaIDByMAL(h.App.Database, malId)
		if err != nil {
			return h.RespondWithError(c, err)
		}
	}

	if mediaId <= 0 || episodeNum <= 0 {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("invalid mediaId/malId or episodeNumber"))
	}

	siblings := h.getOrLoadSkipTimes(mediaId)

	skipTime, found := findSkipTimeForEpisode(siblings, episodeNum)
	if found {
		normalized := normalizeSkipTimeOpRecap(*skipTime)
		var epDur float64
		if normalized.Source != "manual" && normalized.EdOffset > 0 {
			epDur = h.episodeDurations(mediaId)[episodeNum]
		}
		if shouldTriggerOpportunisticSkipScan(&normalized, epDur) {
			h.triggerOpportunisticSkipScan(mediaId)
		}
		return h.RespondWithData(c, &normalized)
	}

	h.triggerOpportunisticSkipScan(mediaId)

	// Phase 5: Fill-forward heuristic (look back up to 3 episodes)
	heuristic := fillForwardHeuristicWithDurations(siblings, episodeNum, h.episodeDurations(mediaId))
	if heuristic != nil {
		return h.RespondWithData(c, heuristic)
	}

	return h.RespondWithData(c, nil)
}

func shouldTriggerOpportunisticSkipScan(st *models.EpisodeSkipTime, duration ...float64) bool {
	if st == nil || st.Source == "manual" {
		return false
	}
	if st.EdOffset <= 0 {
		return true
	}
	if st.OpEnd <= 0 && st.Source != "propagated" {
		return true
	}
	if len(duration) > 0 && duration[0] > 0 && st.EdOffset >= duration[0] {
		return true
	}
	if st.Source == "heuristic" {
		return true
	}
	return (st.Source == "aniskip" || st.Source == "animethemes") && (st.RecapEnd == 0 || st.PreviewEnd == 0)
}

func (h *Handler) triggerOpportunisticSkipScan(mediaId int) {
	// Trigger oportunista: si no hay marcas para este episodio (o la fila es propagada
	// incompleta), lanzamos un scan de detección en segundo plano (una sola vez por serie
	// por run del servidor). Cuando termina invalida skipTimesCache y emite invalidate-queries.
	if d := h.App.SkipDetector; d != nil && h.autoDetectSkipTimesEnabled() && !d.IsScanning(mediaId) && !h.transcodeActive() && d.MarkAttemptedOnce(mediaId) {
		go func(id int) {
			defer func() {
				if r := recover(); r != nil {
					h.App.Logger.Error().Interface("panic", r).Int("mediaId", id).Msg("mediastream: panic in opportunistic skip-time scan")
				}
			}()
			ctx, cancel := context.WithTimeout(h.App.ShutdownCtx(), 45*time.Minute)
			defer cancel()
			if err := d.ScanSeries(ctx, id); err != nil {
				h.App.Logger.Debug().Err(err).Int("mediaId", id).Msg("mediastream: scan oportunista de skip times falló")
				d.ResetAttempted(id)
			}
		}(mediaId)
	}
}

func (h *Handler) episodeDurations(mediaId int) map[int]float64 {
	if h.App == nil || h.App.Database == nil {
		return nil
	}
	lfs, err := db.GetLocalFilesByMediaID(h.App.Database, mediaId)
	if err != nil || len(lfs) == 0 {
		return nil
	}
	out := make(map[int]float64, len(lfs))
	for _, lf := range lfs {
		if lf == nil || lf.GetType() == dto.LocalFileTypeSpecial || lf.GetType() == dto.LocalFileTypeNC {
			continue
		}
		epNum := lf.GetEpisodeNumber()
		if epNum <= 0 || lf.TechnicalInfo == nil {
			continue
		}
		if dur := lf.TechnicalInfo.Duration.Seconds(); dur > 0 {
			if _, exists := out[epNum]; !exists {
				out[epNum] = dur
			}
		}
	}
	return out
}

func (h *Handler) getOrLoadSkipTimes(mediaId int) []models.EpisodeSkipTime {
	if cached, ok := skipTimesCache.Get(mediaId); ok {
		return cached
	}

	var siblings []models.EpisodeSkipTime
	if err := h.App.Database.Gorm().Where("media_id = ?", mediaId).Find(&siblings).Error; err != nil {
		return nil
	}

	skipTimesCache.SetT(mediaId, siblings, skipTimesCacheTTL)
	return siblings
}

// isBogusCommunityRecap discards mid-episode or implausibly long community
// (aniskip) recaps (e.g. DBS E001 143.33–233.33s after an OP ending at ~85s),
// ensuring Web, TV, and Mobile clients never auto-skip mid-episode.
func isBogusCommunityRecap(st models.EpisodeSkipTime) bool {
	if st.Source != "aniskip" || st.RecapEnd <= st.RecapStart || st.RecapEnd <= 0 {
		return false
	}
	if st.RecapStart > 300.0 || st.RecapEnd-st.RecapStart > 240.0 {
		return true
	}
	if st.OpEnd > st.OpStart && st.OpEnd > 0 && st.RecapStart-st.OpEnd > 45.0 {
		return true
	}
	return false
}

// normalizeSkipTimeOpRecap trims or drops contradictory OP/Recap overlaps and
// bogus community recaps on a value copy without mutating the cached siblings slice.
func normalizeSkipTimeOpRecap(st models.EpisodeSkipTime) models.EpisodeSkipTime {
	if isBogusCommunityRecap(st) {
		st.RecapStart = 0
		st.RecapEnd = 0
		return st
	}
	if st.OpEnd <= 0 || st.RecapEnd <= 0 || st.RecapEnd <= st.RecapStart || st.OpEnd <= st.OpStart {
		return st
	}
	if st.RecapStart >= st.OpStart && st.RecapEnd <= st.OpEnd {
		st.RecapStart = 0
		st.RecapEnd = 0
		return st
	}
	if st.RecapStart < st.OpStart && st.RecapEnd > st.OpEnd {
		postLen := st.RecapEnd - st.OpEnd
		preLen := st.OpStart - st.RecapStart
		if postLen >= preLen && postLen >= 1.0 {
			st.RecapStart = st.OpEnd
		} else if preLen >= 1.0 {
			st.RecapEnd = st.OpStart
		} else {
			st.RecapStart = 0
			st.RecapEnd = 0
		}
		if isBogusCommunityRecap(st) {
			st.RecapStart = 0
			st.RecapEnd = 0
		}
		return st
	}
	if st.RecapStart >= st.OpStart && st.RecapStart < st.OpEnd && st.RecapEnd > st.OpEnd {
		if st.RecapEnd-st.OpEnd < 1.0 {
			st.RecapStart = 0
			st.RecapEnd = 0
		} else {
			st.RecapStart = st.OpEnd
		}
		if isBogusCommunityRecap(st) {
			st.RecapStart = 0
			st.RecapEnd = 0
		}
		return st
	}
	if st.RecapStart < st.OpStart && st.RecapEnd > st.OpStart && st.RecapEnd <= st.OpEnd {
		if st.OpStart-st.RecapStart < 1.0 {
			st.RecapStart = 0
			st.RecapEnd = 0
		} else {
			st.RecapEnd = st.OpStart
		}
		if isBogusCommunityRecap(st) {
			st.RecapStart = 0
			st.RecapEnd = 0
		}
		return st
	}
	return st
}

func isFileMeasuredSkipRow(st *models.EpisodeSkipTime) bool {
	if st == nil {
		return false
	}
	switch st.Source {
	case "animethemes", "fpcross":
		return true
	case "subtitle":
		return st.Confidence >= 0.75
	default:
		return false
	}
}

func isLowerTrustSkipSource(source string) bool {
	switch source {
	case "", "aniskip", "propagated", "heuristic", "legacy":
		return true
	default:
		return false
	}
}

// mergeIncomingSkipTime merges a client POST against any existing row so that
// non-manual saves (e.g. AniSkip caching from Web/TV) never clobber manual or
// file-measured marks and never wipe out existing Recap/Preview fields when omitted.
func mergeIncomingSkipTime(existing *models.EpisodeSkipTime, incoming models.EpisodeSkipTime) (models.EpisodeSkipTime, bool) {
	incoming = normalizeSkipTimeOpRecap(incoming)
	if existing == nil {
		return incoming, true
	}
	if incoming.Source == "manual" {
		return incoming, true
	}
	if existing.Source == "manual" {
		return *existing, false
	}

	if isFileMeasuredSkipRow(existing) && isLowerTrustSkipSource(incoming.Source) {
		merged := *existing
		if merged.OpEnd <= 0 && incoming.OpEnd > incoming.OpStart {
			merged.OpStart = incoming.OpStart
			merged.OpEnd = incoming.OpEnd
		}
		if merged.EdOffset <= 0 && incoming.EdOffset > 0 {
			merged.EdOffset = incoming.EdOffset
			merged.EdEnd = incoming.EdEnd
		}
		if merged.RecapEnd <= 0 && incoming.RecapEnd > incoming.RecapStart {
			probe := models.EpisodeSkipTime{
				Source:     incoming.Source,
				OpStart:    merged.OpStart,
				OpEnd:      merged.OpEnd,
				RecapStart: incoming.RecapStart,
				RecapEnd:   incoming.RecapEnd,
			}
			if !isBogusCommunityRecap(probe) {
				merged.RecapStart = incoming.RecapStart
				merged.RecapEnd = incoming.RecapEnd
			}
		}
		if merged.PreviewEnd <= 0 && incoming.PreviewEnd > incoming.PreviewStart {
			if merged.EdOffset <= 0 || merged.EdEnd <= 0 || incoming.PreviewStart >= merged.EdEnd-2.0 {
				merged.PreviewStart = incoming.PreviewStart
				merged.PreviewEnd = incoming.PreviewEnd
			}
		}
		merged = normalizeSkipTimeOpRecap(merged)
		changed := merged.OpStart != existing.OpStart ||
			merged.OpEnd != existing.OpEnd ||
			merged.EdOffset != existing.EdOffset ||
			merged.EdEnd != existing.EdEnd ||
			merged.RecapStart != existing.RecapStart ||
			merged.RecapEnd != existing.RecapEnd ||
			merged.PreviewStart != existing.PreviewStart ||
			merged.PreviewEnd != existing.PreviewEnd
		return merged, changed
	}

	merged := incoming
	if merged.OpEnd <= 0 && existing.OpEnd > existing.OpStart {
		merged.OpStart = existing.OpStart
		merged.OpEnd = existing.OpEnd
	}
	if merged.EdOffset <= 0 && existing.EdOffset > 0 {
		merged.EdOffset = existing.EdOffset
		merged.EdEnd = existing.EdEnd
	}
	if merged.RecapEnd <= 0 && existing.RecapEnd > existing.RecapStart {
		probe := models.EpisodeSkipTime{
			Source:     existing.Source,
			OpStart:    merged.OpStart,
			OpEnd:      merged.OpEnd,
			RecapStart: existing.RecapStart,
			RecapEnd:   existing.RecapEnd,
		}
		if !isBogusCommunityRecap(probe) {
			merged.RecapStart = existing.RecapStart
			merged.RecapEnd = existing.RecapEnd
		}
	}
	if merged.PreviewEnd <= 0 && existing.PreviewEnd > existing.PreviewStart {
		if merged.EdOffset <= 0 || merged.EdEnd <= 0 || existing.PreviewStart >= merged.EdEnd-2.0 {
			merged.PreviewStart = existing.PreviewStart
			merged.PreviewEnd = existing.PreviewEnd
		}
	}
	merged = normalizeSkipTimeOpRecap(merged)
	return merged, true
}

func findSkipTimeForEpisode(siblings []models.EpisodeSkipTime, episodeNum int) (*models.EpisodeSkipTime, bool) {
	for i := range siblings {
		if siblings[i].EpisodeNumber == episodeNum {
			return &siblings[i], true
		}
	}
	return nil, false
}

func fillForwardHeuristic(siblings []models.EpisodeSkipTime, episodeNum int) *models.EpisodeSkipTime {
	return fillForwardHeuristicWithDurations(siblings, episodeNum, nil)
}

func fillForwardHeuristicWithDurations(siblings []models.EpisodeSkipTime, episodeNum int, durations map[int]float64) *models.EpisodeSkipTime {
	if len(siblings) < 2 {
		return nil
	}

	var matchedOp *models.EpisodeSkipTime
	var matchedEd *models.EpisodeSkipTime

	edLeadFromEnd := func(ep models.EpisodeSkipTime) (float64, bool) {
		if dur := durations[ep.EpisodeNumber]; dur > 0 && ep.EdOffset > 0 && dur > ep.EdOffset {
			return dur - ep.EdOffset, true
		}
		return 0, false
	}

	for offset := 1; offset <= 3; offset++ {
		targetEp := episodeNum - offset
		if targetEp <= 0 {
			continue
		}

		for i := range siblings {
			if siblings[i].EpisodeNumber == targetEp {
				if matchedOp == nil && siblings[i].OpEnd > 0 {
					refDur := siblings[i].OpEnd - siblings[i].OpStart
					validCount := 0
					for j := range siblings {
						if siblings[j].OpEnd > 0 &&
							siblings[j].OpStart >= siblings[i].OpStart-2 &&
							siblings[j].OpStart <= siblings[i].OpStart+2 &&
							math.Abs((siblings[j].OpEnd-siblings[j].OpStart)-refDur) <= 3 {
							validCount++
						}
					}
					if validCount >= 2 {
						ref := siblings[i]
						matchedOp = &ref
					}
				}

				if matchedEd == nil && siblings[i].EdOffset != 0 {
					validEdCount := 0
					refLead, hasRefLead := edLeadFromEnd(siblings[i])
					for j := range siblings {
						if siblings[j].EdOffset == 0 {
							continue
						}
						if hasRefLead {
							if sibLead, ok := edLeadFromEnd(siblings[j]); ok {
								if math.Abs(sibLead-refLead) <= 3 {
									validEdCount++
								}
								continue
							}
						}
						if siblings[j].EdOffset >= siblings[i].EdOffset-3 && siblings[j].EdOffset <= siblings[i].EdOffset+3 {
							validEdCount++
						}
					}
					if validEdCount >= 2 {
						ref := siblings[i]
						matchedEd = &ref
					}
				}
			}
		}
		if matchedOp != nil && matchedEd != nil {
			break
		}
	}

	if matchedOp != nil || matchedEd != nil {
		res := &models.EpisodeSkipTime{
			MediaID:       siblings[0].MediaID,
			EpisodeNumber: episodeNum,
			Source:        "heuristic",
		}
		if matchedOp != nil {
			res.OpStart = matchedOp.OpStart
			res.OpEnd = matchedOp.OpEnd
		}
		if matchedEd != nil {
			curDur := durations[episodeNum]
			refDur := durations[matchedEd.EpisodeNumber]
			if curDur > 0 && refDur > 0 && matchedEd.EdOffset > 0 && refDur > matchedEd.EdOffset {
				leadFromEnd := refDur - matchedEd.EdOffset
				if curDur > leadFromEnd {
					res.EdOffset = curDur - leadFromEnd
					if matchedEd.EdEnd > 0 {
						if refDur-matchedEd.EdEnd <= 5.0 {
							res.EdEnd = curDur
						} else {
							span := matchedEd.EdEnd - matchedEd.EdOffset
							if span > 0 {
								res.EdEnd = math.Min(curDur, res.EdOffset+span)
							}
						}
					}
				}
			} else {
				res.EdOffset = matchedEd.EdOffset
				res.EdEnd = matchedEd.EdEnd
				if curDur > 0 && res.EdEnd > curDur {
					res.EdEnd = curDur
				}
			}
		}
		if res.OpEnd > 0 || res.EdOffset > 0 {
			return res
		}
	}
	return nil
}

func invalidateSkipTimesCache(mediaId int) {
	skipTimesCache.Delete(mediaId)
}

// HandleSaveEpisodeSkipTimes saves the skip times for an episode.
//
//	@summary save episode skip times.
//	@desc This saves custom skip times for an episode. If applyToSeason is true, it propagates it as default offsets for all other episodes of the same series.
//	@route /api/v1/mediastream/skip-times [POST]
func (h *Handler) HandleSaveEpisodeSkipTimes(c echo.Context) error {
	type body struct {
		MediaID       int     `json:"mediaId"`
		MalID         int     `json:"malId"`
		EpisodeNumber int     `json:"episodeNumber"`
		OpStart       float64 `json:"opStart"`
		OpEnd         float64 `json:"opEnd"`
		EdOffset      float64 `json:"edOffset"`
		EdEnd         float64 `json:"edEnd"`
		RecapStart    float64 `json:"recapStart"`
		RecapEnd      float64 `json:"recapEnd"`
		PreviewStart  float64 `json:"previewStart"`
		PreviewEnd    float64 `json:"previewEnd"`
		Source        string  `json:"source"`
		Confidence    float64 `json:"confidence"`
		ApplyToSeason bool    `json:"applyToSeason"`
	}

	var b body
	if err := c.Bind(&b); err != nil {
		return h.RespondWithError(c, err)
	}

	// Resolve mediaId if malId is provided instead
	mediaID := b.MediaID
	if mediaID == 0 && b.MalID > 0 {
		var err error
		mediaID, err = db.ResolvePublicMediaIDByMAL(h.App.Database, b.MalID)
		if err != nil {
			return h.RespondWithError(c, err)
		}
	}

	if mediaID <= 0 || b.EpisodeNumber <= 0 {
		return h.RespondWithError(c, fmt.Errorf("invalid mediaId/malId or episodeNumber"))
	}

	// D7: Validación de rangos (integridad)
	if b.OpStart < 0 || b.OpEnd < 0 || b.EdOffset < 0 || b.EdEnd < 0 || b.RecapStart < 0 || b.RecapEnd < 0 || b.PreviewStart < 0 || b.PreviewEnd < 0 {
		return h.RespondWithCodeError(c, 400, fmt.Errorf("invalid skip times: cannot be negative"))
	}
	if b.OpEnd > 0 && b.OpStart >= b.OpEnd {
		return h.RespondWithCodeError(c, 400, fmt.Errorf("invalid skip times: op start must be before op end"))
	}
	if b.EdEnd > 0 && b.EdOffset >= b.EdEnd {
		return h.RespondWithCodeError(c, 400, fmt.Errorf("invalid skip times: ed start must be before ed end"))
	}
	if b.RecapEnd > 0 && b.RecapStart >= b.RecapEnd {
		return h.RespondWithCodeError(c, 400, fmt.Errorf("invalid skip times: recap start must be before recap end"))
	}
	if b.PreviewEnd > 0 && b.PreviewStart >= b.PreviewEnd {
		return h.RespondWithCodeError(c, 400, fmt.Errorf("invalid skip times: preview start must be before preview end"))
	}
	// Tiempos absurdos (> 10 horas)
	if b.OpEnd > 36000 || b.EdEnd > 36000 || b.RecapEnd > 36000 || b.PreviewEnd > 36000 {
		return h.RespondWithCodeError(c, 400, fmt.Errorf("invalid skip times: unreasonably large"))
	}

	// Load any existing row to protect higher-trust sources and avoid wiping Recap/Preview on partial saves.
	var existingRow models.EpisodeSkipTime
	var existingPtr *models.EpisodeSkipTime
	if err := h.App.Database.Gorm().Where("media_id = ? AND episode_number = ?", mediaID, b.EpisodeNumber).First(&existingRow).Error; err == nil {
		existingPtr = &existingRow
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return h.RespondWithError(c, err)
	}

	incoming := models.EpisodeSkipTime{
		MediaID:       mediaID,
		EpisodeNumber: b.EpisodeNumber,
		OpStart:       b.OpStart,
		OpEnd:         b.OpEnd,
		EdOffset:      b.EdOffset,
		EdEnd:         b.EdEnd,
		RecapStart:    b.RecapStart,
		RecapEnd:      b.RecapEnd,
		PreviewStart:  b.PreviewStart,
		PreviewEnd:    b.PreviewEnd,
		Source:        b.Source,
		Confidence:    b.Confidence,
	}

	skipTime, shouldWrite := mergeIncomingSkipTime(existingPtr, incoming)
	if shouldWrite {
		err := h.App.Database.Gorm().Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "media_id"}, {Name: "episode_number"}},
			DoUpdates: clause.AssignmentColumns([]string{"op_start", "op_end", "ed_offset", "ed_end", "recap_start", "recap_end", "preview_start", "preview_end", "source", "confidence"}),
		}).Create(&skipTime).Error
		if err != nil {
			return h.RespondWithError(c, err)
		}
		invalidateSkipTimesCache(mediaID)
	}

	// Propagate if requested
	episodesUpdated := 0
	// appliedToSeason refleja lo que pasó, no lo que se pidió: la propagación
	// puede saltearse (fuente heurística) o fallar sin invalidar el guardado
	// del episodio actual, que sí se hizo.
	appliedToSeason := false
	seasonError := ""
	// D4/D7: Solo propagar si la confianza es alta o la fuente es 100% segura.
	// No propagar "heuristic" que ensucia los demás episodios.
	if b.ApplyToSeason && b.Source != "heuristic" && b.Confidence > 0 {
		episodes, err := h.skipTimeSeasonEpisodes(c.Request().Context(), mediaID, b.EpisodeNumber)
		if err == nil {
			var existingSiblings []models.EpisodeSkipTime
			existingByEp := make(map[int]models.EpisodeSkipTime)
			if qerr := h.App.Database.Gorm().Where("media_id = ?", mediaID).Find(&existingSiblings).Error; qerr == nil {
				for _, s := range existingSiblings {
					existingByEp[s.EpisodeNumber] = s
				}
			}
			var skipTimes []models.EpisodeSkipTime
			for _, ep := range episodes {
				number := skipTimeEpisodeNumber(ep)
				if number == b.EpisodeNumber {
					continue // skip the current one
				}
				if ex, hasEx := existingByEp[number]; hasEx && (ex.Source == "manual" || isFileMeasuredSkipRow(&ex)) {
					continue // never overwrite manual or file-measured episodes with propagated OP
				}
				skipTimes = append(skipTimes, models.EpisodeSkipTime{
					MediaID:       mediaID,
					EpisodeNumber: number,
					OpStart:       b.OpStart,
					OpEnd:         b.OpEnd,
					// D3: No copiar Ed absoluto, su posición real varía según duración.
					EdOffset:   0,
					EdEnd:      0,
					Source:     "propagated",
					Confidence: b.Confidence,
				})
			}
			if len(skipTimes) > 0 {
				if err := h.App.Database.Gorm().Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "media_id"}, {Name: "episode_number"}},
					DoUpdates: clause.AssignmentColumns([]string{"op_start", "op_end", "ed_offset", "ed_end", "source", "confidence"}),
				}).Create(&skipTimes).Error; err != nil {
					h.App.Logger.Error().Err(err).Msg("mediastream: failed to propagate skip times to season")
					seasonError = "no se pudieron propagar los tiempos al resto de la temporada"
				} else {
					episodesUpdated = len(skipTimes)
					appliedToSeason = true
					invalidateSkipTimesCache(mediaID)
				}
			} else {
				appliedToSeason = true
			}
		} else {
			h.App.Logger.Warn().Err(err).Int("mediaID", mediaID).Msg("mediastream: failed to query episodes for season propagation")
			seasonError = "no se pudieron leer los episodios de la temporada"
		}
	}

	resp := map[string]interface{}{
		"saved":           true,
		"episodesUpdated": episodesUpdated,
		"appliedToSeason": appliedToSeason,
	}
	if seasonError != "" {
		resp["seasonError"] = seasonError
	}
	return h.RespondWithData(c, resp)
}

func skipTimeEpisodeNumber(ep models.LibraryEpisode) int {
	if ep.AbsoluteNumber > 0 {
		return ep.AbsoluteNumber
	}
	return ep.EpisodeNumber
}

func (h *Handler) skipTimeSeasonEpisodes(ctx context.Context, mediaID, episodeNumber int) ([]models.LibraryEpisode, error) {
	media, err := db.ResolveLibraryMediaByPublicID(h.App.Database, mediaID)
	if err != nil {
		return nil, err
	}
	if media == nil {
		return nil, gorm.ErrRecordNotFound
	}
	var episodes []models.LibraryEpisode
	if err := h.App.Database.Gorm().WithContext(ctx).
		Select("episode_number", "absolute_number", "season_number").
		Where("library_media_id = ?", media.ID).Find(&episodes).Error; err != nil {
		return nil, err
	}
	season, found := 0, false
	for _, ep := range episodes {
		if skipTimeEpisodeNumber(ep) == episodeNumber {
			if found {
				return nil, errors.New("ambiguous episode number for season propagation")
			}
			season, found = ep.SeasonNumber, true
		}
	}
	if !found {
		return nil, gorm.ErrRecordNotFound
	}
	result := make([]models.LibraryEpisode, 0, len(episodes))
	for _, ep := range episodes {
		if ep.SeasonNumber == season && skipTimeEpisodeNumber(ep) > 0 {
			result = append(result, ep)
		}
	}
	return result, nil
}

// autoDetectSkipTimesEnabled indica si el scan oportunista de skip times está
// habilitado en la configuración de la biblioteca (default true).
func (h *Handler) autoDetectSkipTimesEnabled() bool {
	settings := h.App.SettingsSnapshot()
	if settings == nil {
		return false
	}
	return settings.GetLibrary().AutoDetectSkipTimes
}

// transcodeActive indica si hay una reproducción en curso servida por el
// transcoder (que compite fuerte por CPU/IO). El direct play es barato y no se
// considera. Ante cualquier duda (repo no inicializado) devolvemos false para no
// bloquear la detección.
func (h *Handler) transcodeActive() bool {
	if h == nil || h.App == nil || h.App.MediastreamRepository == nil {
		return false
	}
	return h.App.MediastreamRepository.HasActiveTranscode()
}

// HandleScanEpisodeSkipTimes triggers a background scan to detect skip times for a series.
//
//	@summary trigger skip times auto-scan.
//	@desc Starts a background detection job (AnimeThemes → cross-episode fingerprint → ASS subtitles) to find intro/outro boundaries for all episodes of a series.
//	@route /api/v1/mediastream/skip-times/scan [POST]
func (h *Handler) HandleScanEpisodeSkipTimes(c echo.Context) error {
	type body struct {
		MediaID int `json:"mediaId"`
	}

	var b body
	if err := c.Bind(&b); err != nil {
		return h.RespondWithError(c, err)
	}
	if b.MediaID == 0 {
		return h.RespondWithError(c, fmt.Errorf("invalid mediaId"))
	}

	detector := h.App.SkipDetector
	if detector == nil {
		return h.RespondWithError(c, fmt.Errorf("skip detector is not initialized yet"))
	}
	if detector.IsScanning(b.MediaID) {
		return h.RespondWithCodeError(c, 409, fmt.Errorf("a scan is already in progress for this series"))
	}

	// Async para no bloquear el request HTTP: un scan puede tardar minutos.
	go func() {
		defer func() {
			if r := recover(); r != nil {
				h.App.Logger.Error().Interface("panic", r).Int("mediaId", b.MediaID).Msg("mediastream: panic in auto skip-time scan")
			}
		}()
		ctx, cancel := context.WithTimeout(h.App.ShutdownCtx(), 45*time.Minute)
		defer cancel()
		if err := detector.ScanSeries(ctx, b.MediaID); err != nil {
			h.App.Logger.Error().Err(err).Int("mediaId", b.MediaID).Msg("mediastream: auto skip-time scan failed")
		}
	}()

	return h.RespondWithData(c, map[string]any{"ok": true, "message": "Scan started"})
}

// HandleScanAllSkipTimes triggers a library-wide background skip-times scan.
//
//	@summary trigger library-wide skip times scan.
//	@desc Runs the skip-times detection chain (AnimeThemes → cross-episode fingerprint → ASS subtitles) for every series with local files, sequentially, in the background. Progress is emitted via SKIP_SCAN_STATUS events with mediaId -1.
//	@route /api/v1/mediastream/skip-times/scan-all [POST]
func (h *Handler) HandleScanAllSkipTimes(c echo.Context) error {
	detector := h.App.SkipDetector
	if detector == nil {
		return h.RespondWithError(c, fmt.Errorf("skip detector is not initialized yet"))
	}
	if detector.IsLibraryScanning() {
		// 409 (como el escaneo por serie): el front lo muestra como "en curso"
		// y sigue su progreso, en vez de un error genérico.
		return h.RespondWithCodeError(c, http.StatusConflict, fmt.Errorf("a library-wide scan is already in progress"))
	}

	// Async y sin timeout global: una biblioteca grande puede tardar horas; cada
	// serie ya tiene su propio timeout dentro de ScanLibrary.
	go func() {
		defer func() {
			if r := recover(); r != nil {
				h.App.Logger.Error().Interface("panic", r).Msg("mediastream: panic in library-wide skip-time scan")
			}
		}()
		if err := detector.ScanLibrary(h.App.ShutdownCtx()); err != nil {
			h.App.Logger.Error().Err(err).Msg("mediastream: library-wide skip-time scan failed")
		}
	}()

	return h.RespondWithData(c, map[string]any{"ok": true, "message": "Library scan started"})
}

// HandleDiagnoseSkipTimes runs subtitle-based skip detection in dry-run mode and returns explainable diagnostics.
//
//	@summary diagnose skip times from subtitles.
//	@desc Analyzes subtitles (external, cached, or MKV cue windows) for OP, Recap, ED, and Preview without modifying the database.
//	@returns []skipdetect.EpisodeDiagnosis
//	@route /api/v1/mediastream/skip-times/diagnose [GET]
func (h *Handler) HandleDiagnoseSkipTimes(c echo.Context) error {
	mediaIdStr := c.QueryParam("mediaId")
	malIdStr := c.QueryParam("malId")
	episodeNumStr := c.QueryParam("episodeNumber")

	var mediaId, malId, episodeNum int
	if mediaIdStr != "" {
		if v, err := strconv.Atoi(mediaIdStr); err == nil && v > 0 {
			mediaId = v
		}
	}
	if malIdStr != "" {
		if v, err := strconv.Atoi(malIdStr); err == nil && v > 0 {
			malId = v
		}
	}
	if episodeNumStr != "" {
		if v, err := strconv.Atoi(episodeNumStr); err == nil && v > 0 {
			episodeNum = v
		}
	}

	if mediaId == 0 && malId > 0 {
		var err error
		mediaId, err = db.ResolvePublicMediaIDByMAL(h.App.Database, malId)
		if err != nil {
			return h.RespondWithError(c, err)
		}
	}
	if mediaId <= 0 {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("invalid mediaId or malId"))
	}

	detector := h.App.SkipDetector
	if detector == nil {
		return h.RespondWithError(c, fmt.Errorf("skip detector is not initialized yet"))
	}

	diags, err := detector.DiagnoseSeries(c.Request().Context(), mediaId, episodeNum)
	if err != nil {
		return h.RespondWithError(c, err)
	}
	return h.RespondWithData(c, diags)
}

// HandleResolveMAL resolves a media's MAL ID dynamically.
//
//	@summary resolve MAL ID.
//	@desc Looks up MAL ID on Jikan.
//	@route /api/v1/mediastream/skip-times/resolve-mal [GET]
func (h *Handler) HandleResolveMAL(c echo.Context) error {
	mediaIdStr := c.QueryParam("mediaId")
	mediaId, err := strconv.Atoi(mediaIdStr)
	if err != nil || mediaId <= 0 {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("valid positive mediaId is required"))
	}

	// mediaId es el id EXTERNO (derivado de TMDB), no la PK de library_media:
	// buscarlo por PK devolvía siempre ErrRecordNotFound y este endpoint
	// respondía malId=nil para TODA la librería, dejando sin MAL id al fallback
	// de AniSkip. Ver db.GetLibraryMediaByExternalMediaID.
	lmPtr, err := db.GetLibraryMediaByExternalMediaID(h.App.Database, mediaId)
	if err != nil {
		// Media que no está en la librería local (p. ej. entrada online pura):
		// es un "sin mapeo" esperable, no un error del servidor.
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return h.RespondWithData(c, map[string]interface{}{"malId": nil})
		}
		return h.RespondWithError(c, err)
	}
	lm := *lmPtr
	// Deterministic TMDB→MAL map for the Dragon Ball franchise.
	// Authoritative and offline (no Jikan dependency): it wins even over a stored
	// myanimelist_id, so a wrong non-zero id (not just 0) is corrected for these 6 series.
	// TMDB IDs match dragonBallArcs in internal/library/anime/intelligence.go.
	var dragonBallMalMap = map[int]int{
		12609:  223,   // Dragon Ball
		12971:  813,   // Dragon Ball Z
		12697:  225,   // Dragon Ball GT
		61709:  6033,  // Dragon Ball Z Kai
		42705:  6033,  // Dragon Ball Z Kai (alt TMDB id)
		62715:  30694, // Dragon Ball Super
		236994: 56894, // Dragon Ball Daima
	}
	if malID, ok := dragonBallMalMap[lm.TmdbID]; ok {
		if lm.MyanimelistId != malID {
			if err := db.UpdateLibraryMediaMappings(h.App.Database, lm.ID, lm.AnidbId, malID); err != nil {
				h.App.Logger.Warn().Err(err).Uint("mediaId", lm.ID).Int("malId", malID).Msg("mediastream: could not persist MAL id mapping")
			}
		}
		return h.RespondWithData(c, map[string]interface{}{"malId": malID})
	}

	if lm.MyanimelistId > 0 {
		return h.RespondWithData(c, map[string]interface{}{"malId": lm.MyanimelistId})
	}

	searchTitle := lm.TitleEnglish
	if searchTitle == "" {
		searchTitle = lm.TitleRomaji
	}
	if searchTitle == "" {
		searchTitle = lm.TitleOriginal
	}

	if searchTitle != "" {
		res, sfErr, _ := jikanSingleFlight.Do(searchTitle, func() (interface{}, error) {
			// No el ctx del request: singleflight comparte esta llamada con todos
			// los que esperan y cancelar al primero los cancelaría a todos.
			// Va por el cliente compartido: con Jikan caído corta de inmediato en vez de
			// esperar el timeout en cada ficha.
			search, err := jikan.Shared(h.App.Logger).SearchAnime(h.App.ShutdownCtx(), searchTitle)
			if err != nil {
				return 0, err
			}
			if len(search.Data) > 0 && search.Data[0].MalID > 0 {
				return search.Data[0].MalID, nil
			}
			return 0, errors.New("no mal_id found")
		})

		if sfErr == nil {
			if malId, ok := res.(int); ok && malId > 0 {
				if err := db.UpdateLibraryMediaMappings(h.App.Database, lm.ID, lm.AnidbId, malId); err != nil {
					h.App.Logger.Warn().Err(err).Uint("mediaId", lm.ID).Int("malId", malId).Msg("mediastream: could not persist MAL id mapping")
				}
				return h.RespondWithData(c, map[string]interface{}{"malId": malId})
			}
		}
	}

	return h.RespondWithData(c, map[string]interface{}{"malId": nil})
}

// HandleGetFFmpegStatus returns the current status and resolved paths of FFmpeg and FFprobe.
//
//	@summary get ffmpeg binary status.
//	@desc This returns the status and version of ffmpeg and ffprobe binaries.
//	@returns ffmpegutil.FFmpegStatus
//	@route /api/v1/mediastream/ffmpeg/status [GET]
func (h *Handler) HandleGetFFmpegStatus(c echo.Context) error {
	mSettings, _ := h.App.Database.GetMediastreamSettings()
	var customFfmpeg, customFfprobe string
	if mSettings != nil {
		customFfmpeg = mSettings.FfmpegPath
		customFfprobe = mSettings.FfprobePath
	}

	var status ffmpegutil.FFmpegStatus = h.App.FFmpegManager.GetStatus(customFfmpeg, customFfprobe)
	return h.RespondWithData(c, status)
}

// HandleInstallFFmpeg starts background download and installation of FFmpeg and FFprobe.
//
//	@summary install ffmpeg binaries.
//	@desc Downloads and extracts ffmpeg and ffprobe into cache/bin directory.
//	@route /api/v1/mediastream/ffmpeg/install [POST]
func (h *Handler) HandleInstallFFmpeg(c echo.Context) error {
	if h.App.Cloud.Enabled {
		return echo.NewHTTPError(http.StatusNotFound, "la instalación de ffmpeg no está disponible en modo nube")
	}
	go func() {
		defer func() {
			if r := recover(); r != nil {
				h.App.Logger.Error().Interface("panic", r).Msg("mediastream: panic installing FFmpeg binaries")
			}
		}()
		ctx, cancel := context.WithTimeout(h.App.ShutdownCtx(), 15*time.Minute)
		defer cancel()

		err := h.App.FFmpegManager.EnsureBinaries(ctx, func(pct int, msg string) {
			h.App.WSEventManager.SendEvent("ffmpeg-download-progress", map[string]interface{}{
				"progress": pct,
				"status":   msg,
			})
		})

		if err != nil {
			h.App.Logger.Error().Err(err).Msg("ffmpegutil: Error durante la instalación de FFmpeg")
			h.App.WSEventManager.SendEvent(events.ErrorToast, fmt.Sprintf("Error instalando FFmpeg: %v", err))
			h.App.WSEventManager.SendEvent("ffmpeg-download-progress", map[string]interface{}{
				"progress": 0,
				"status":   "Error en la instalación",
				"error":    err.Error(),
			})
		} else {
			h.App.Logger.Info().Msg("ffmpegutil: FFmpeg y FFprobe instalados y listos")
			h.App.WSEventManager.SendEvent(events.SuccessToast, "FFmpeg y FFprobe instalados correctamente")
			h.App.WSEventManager.SendEvent("ffmpeg-download-progress", map[string]interface{}{
				"progress": 100,
				"status":   "Instalado correctamente",
			})
			if mSettings, ok := h.App.Database.GetMediastreamSettings(); ok {
				h.App.MediastreamRepository.InitializeModules(mSettings, h.App.Config.Cache.Dir, h.App.Config.Cache.TranscodeDir)
			}
		}
	}()

	return h.RespondWithData(c, map[string]interface{}{
		"started": true,
	})
}
