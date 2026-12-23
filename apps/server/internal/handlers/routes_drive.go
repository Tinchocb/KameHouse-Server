package handlers

import (
	"context"
	"io"

	"kamehouse/internal/mkvsubs"

	"github.com/labstack/echo/v4"
)

// RegisterDriveRoutes registers Google Drive endpoints.
func (h *Handler) RegisterDriveRoutes(v1 *echo.Group) {
	if repo := h.App.MediastreamRepository; repo != nil {
		repo.SetDriveSourceFactory(h.driveSubtitleSource)
		repo.SetDriveDirectSourceFactory(h.driveSubtitleDirectSource)
	}
	if d := h.App.SkipDetector; d != nil {
		d.SetMKVSourceOpener(func(ctx context.Context, path string) (mkvsubs.Source, io.Closer, error) {
			src, err := h.driveSubtitleSource(ctx, path)
			return src, nil, err
		})
	}
	drive := v1.Group("/drive")
	drive.GET("/auth-url", h.HandleDriveAuthURL)
	drive.GET("/callback", h.HandleDriveCallback)
	drive.GET("/status", h.HandleDriveStatus)
	drive.POST("/disconnect", h.HandleDriveDisconnect)
	drive.GET("/export-share", h.HandleDriveExportShare)
	drive.POST("/import-share", h.HandleDriveImportShare)
	drive.GET("/folders", h.HandleDriveFolders)
	drive.PUT("/folder", h.HandleDriveSelectFolder)
	drive.GET("/play", h.HandleDrivePlay)
	drive.HEAD("/play", h.HandleDrivePlay)
	drive.POST("/scan", h.HandleDriveScan)
	drive.GET("/subtitles/status", h.HandleDriveSubtitlesStatus)
	drive.POST("/subtitles/extract", h.HandleDriveSubtitlesExtract)
	drive.POST("/subtitles/cancel", h.HandleDriveSubtitlesCancel)
	drive.POST("/subtitles/window", h.HandleDriveSubtitlesWindow)
	drive.POST("/subtitles/title-card", h.HandleDriveSubtitlesTitleCard)

	h.startDriveAutoSync()
}
