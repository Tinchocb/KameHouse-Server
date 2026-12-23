package handlers

import (
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"kamehouse/internal/util"

	"github.com/labstack/echo/v4"
)

// audioExtensions son los formatos que el <audio> del navegador puede reproducir.
var audioExtensions = map[string]bool{
	".mp3":  true,
	".m4a":  true,
	".aac":  true,
	".ogg":  true,
	".oga":  true,
	".opus": true,
	".flac": true,
	".wav":  true,
	".webm": true,
}

func isAllowedSystemDir(cleanDir string) bool {
	return !util.IsBlockedSystemDir(cleanDir)
}

// Only the host may browse arbitrary folders. Remote players can access the
// music root saved locally in settings (including its openings subdirectory).
func (h *Handler) authorizeMusicDirectory(c echo.Context, dir string) (string, error) {
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", echo.NewHTTPError(http.StatusBadRequest, "music directory does not exist")
	}
	realDir, err = filepath.Abs(realDir)
	if err != nil || !isAllowedSystemDir(realDir) {
		return "", echo.NewHTTPError(http.StatusForbidden, "music directory forbidden")
	}
	if !(h.App != nil && h.App.Cloud.Enabled) && isLoopbackRequest(c) {
		return realDir, nil
	}
	if h.App == nil || h.App.Database == nil {
		return "", echo.NewHTTPError(http.StatusForbidden, "music directory is not shared")
	}
	theme, err := h.App.Database.GetTheme()
	if err != nil || theme == nil || strings.TrimSpace(theme.BgMusicDir) == "" {
		return "", echo.NewHTTPError(http.StatusForbidden, "music directory is not shared")
	}
	root, err := filepath.EvalSymlinks(theme.BgMusicDir)
	if err != nil {
		return "", echo.NewHTTPError(http.StatusForbidden, "music directory is not shared")
	}
	root, err = filepath.Abs(root)
	rel, relErr := filepath.Rel(root, realDir)
	if err != nil || relErr != nil || (rel != "." && !util.IsFileUnderDir(root, realDir)) {
		return "", echo.NewHTTPError(http.StatusForbidden, "music directory is not shared")
	}
	return realDir, nil
}

type BackgroundMusicTrack struct {
	Name string `json:"name"`
	File string `json:"file"`
}

type BackgroundMusicScanResponse struct {
	Dir    string                 `json:"dir"`
	Tracks []BackgroundMusicTrack `json:"tracks"`
}

// HandleScanBackgroundMusic
//
//	@summary lista los archivos de audio de la carpeta indicada para usarlos como música de fondo.
//	@route /api/v1/music/scan [GET]
//	@returns handlers.BackgroundMusicScanResponse
func (h *Handler) HandleScanBackgroundMusic(c echo.Context) error {
	dir := strings.TrimSpace(c.QueryParam("dir"))
	if dir == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "missing 'dir' query parameter")
	}

	cleanDir, verr := validateBrowserPath(dir)
	if verr != nil {
		msg := verr.Error()
		if strings.Contains(msg, "system directory") {
			return echo.NewHTTPError(http.StatusForbidden, "access to system directory forbidden")
		}
		return echo.NewHTTPError(http.StatusBadRequest, "path traversal not allowed")
	}
	if !isAllowedSystemDir(cleanDir) {
		return echo.NewHTTPError(http.StatusForbidden, "access to system directory forbidden")
	}
	cleanDir, err := h.authorizeMusicDirectory(c, cleanDir)
	if err != nil {
		return err
	}
	info, err := os.Stat(cleanDir)
	if err != nil || !info.IsDir() {
		return echo.NewHTTPError(http.StatusBadRequest, "directory does not exist or is not a directory")
	}

	entries, err := os.ReadDir(cleanDir)
	if err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "could not read directory")
	}

	tracks := make([]BackgroundMusicTrack, 0)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		if !audioExtensions[ext] {
			continue
		}
		tracks = append(tracks, BackgroundMusicTrack{
			Name: strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name())),
			File: entry.Name(),
		})
	}

	sort.Slice(tracks, func(i, j int) bool {
		return strings.ToLower(tracks[i].Name) < strings.ToLower(tracks[j].Name)
	})

	return JSONSuccess(c, BackgroundMusicScanResponse{
		Dir:    cleanDir,
		Tracks: tracks,
	})
}

// HandleStreamBackgroundMusic
//
//	@summary sirve un archivo de audio de la carpeta de música de fondo (soporta byte-range).
//	@route /api/v1/music/stream [GET]
func (h *Handler) HandleStreamBackgroundMusic(c echo.Context) error {
	dir := strings.TrimSpace(c.QueryParam("dir"))
	file := c.QueryParam("file")
	if dir == "" || file == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "missing 'dir' or 'file' query parameter")
	}

	// Solo se aceptan nombres de archivo planos dentro de la carpeta escaneada.
	if file != filepath.Base(file) || file == "." || file == ".." {
		return echo.NewHTTPError(http.StatusBadRequest, "invalid file name")
	}
	if strings.Contains(strings.ToLower(file), "%2e") || strings.Contains(file, "\x00") {
		return echo.NewHTTPError(http.StatusBadRequest, "invalid file name")
	}
	if !audioExtensions[strings.ToLower(filepath.Ext(file))] {
		return echo.NewHTTPError(http.StatusBadRequest, "unsupported audio format")
	}

	cleanDir, verr := validateBrowserPath(dir)
	if verr != nil {
		msg := verr.Error()
		if strings.Contains(msg, "system directory") {
			return echo.NewHTTPError(http.StatusForbidden, "access to system directory forbidden")
		}
		return echo.NewHTTPError(http.StatusBadRequest, "path traversal not allowed")
	}
	if !isAllowedSystemDir(cleanDir) {
		return echo.NewHTTPError(http.StatusForbidden, "access to system directory forbidden")
	}
	cleanDir, err := h.authorizeMusicDirectory(c, cleanDir)
	if err != nil {
		return err
	}
	path := filepath.Clean(filepath.Join(cleanDir, file))
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		return echo.NewHTTPError(http.StatusNotFound, "file not found")
	}
	if !util.IsFileUnderDir(cleanDir, path) {
		return echo.NewHTTPError(http.StatusBadRequest, "invalid file path")
	}

	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return echo.NewHTTPError(http.StatusNotFound, "file not found")
	}

	return c.File(path)
}
