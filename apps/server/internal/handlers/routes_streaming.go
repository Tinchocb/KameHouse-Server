package handlers

import (
	"github.com/labstack/echo/v4"
)

// RegisterStreamingRoutes registers all media streaming, direct stream, and mediastream routes.
func (h *Handler) RegisterStreamingRoutes(v1 *echo.Group) {
	if d := h.App.SkipDetector; d != nil {
		d.SetOnSeriesUpdated(invalidateSkipTimesCache)
	}
	// Media Stream
	v1Mediastream := v1.Group("/mediastream")
	v1Mediastream.GET("/ffmpeg/status", h.HandleGetFFmpegStatus)
	if !h.App.Cloud.Enabled {
		v1Mediastream.POST("/ffmpeg/install", h.HandleInstallFFmpeg)
	}
	v1Mediastream.POST("/request", h.HandleRequestMediastreamMediaContainer)
	v1Mediastream.POST("/preload", h.HandlePreloadMediastreamMediaContainer)
	v1Mediastream.POST("/shutdown-transcode", h.HandleMediastreamShutdownTranscodeStream)
	v1Mediastream.POST("/pretranscode", h.HandleEnqueuePreTranscode)
	v1Mediastream.GET("/pretranscode", h.HandleGetPreTranscodeJobs)
	v1Mediastream.DELETE("/pretranscode/:hash", h.HandleCancelPreTranscode)
	v1Mediastream.GET("/direct/play", h.HandleMediastreamDirectPlay)
	v1Mediastream.GET("/transcode/*", h.HandleMediastreamTranscode)
	v1Mediastream.GET("/hls/*", h.HandleMediastreamServeOptimizedStatic)
	// El front pide /subtitles (texto) y /subs/pgs (imagen/PGS); no hay mas alias.
	v1Mediastream.GET("/subs/pgs", h.HandleMediastreamGetPGSEvents)
	v1Mediastream.GET("/subtitles", h.HandleMediastreamGetSubtitles)
	v1Mediastream.GET("/att/*", h.HandleMediastreamGetAttachments)
	v1Mediastream.GET("/skip-times", h.HandleGetEpisodeSkipTimes)
	v1Mediastream.POST("/skip-times", h.HandleSaveEpisodeSkipTimes)
	v1Mediastream.GET("/skip-times/diagnose", h.HandleDiagnoseSkipTimes)
	v1Mediastream.GET("/skip-times/resolve-mal", h.HandleResolveMAL)
	v1Mediastream.POST("/skip-times/scan", h.HandleScanEpisodeSkipTimes)
	v1Mediastream.POST("/skip-times/scan-all", h.HandleScanAllSkipTimes)

	// Video Thumbnail
	v1.GET("/video-thumbnail", h.HandleGetVideoThumbnail)
	v1.GET("/video-storyboard", h.HandleGetStoryboard)
}
