package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"kamehouse/internal/util"
	"kamehouse/internal/util/cache"
	"kamehouse/internal/util/ffmpegutil"
	"kamehouse/internal/util/resourcebudget"
	"kamehouse/internal/util/result"

	"github.com/labstack/echo/v4"
	"golang.org/x/sync/singleflight"
)

const (
	// Versioned URLs (?v=) change whenever the source file does, so they can be cached forever.
	thumbnailCacheControlImmutable = "public, max-age=31536000, immutable"
	thumbnailCacheControlDefault   = "public, max-age=86400, stale-while-revalidate=604800"

	// Disk eviction works at day granularity; touching more often only adds writes.
	thumbnailTouchMinAge = 24 * time.Hour
	// A file ffmpeg couldn't extract a frame from is not retried on every render.
	thumbnailFailedTTL = 30 * time.Minute
	// How long a flight may wait for a free ffmpeg slot before giving up.
	thumbnailQueueTimeout = 30 * time.Second
)

var (
	thumbnailSingleFlight singleflight.Group
	// singleflight only dedupes identical keys: without this cap a cold grid spawns one
	// ffprobe+ffmpeg per tile at the same time.
	thumbnailGenSem = make(chan struct{}, thumbnailGenConcurrency())
	// Bound failures as well as successful images: expired one-off hashes must
	// not accumulate forever when a large library contains broken files.
	thumbnailFailed = result.NewBoundedCache[string, bool](2048)

	errThumbnailUnavailable = errors.New("thumbnail extraction failed recently")
)

func thumbnailGenConcurrency() int {
	return min(max(runtime.GOMAXPROCS(0)/2, 2), 4)
}

// isLexicallyUnder reports whether path is inside dir by path syntax alone,
// without touching the filesystem.
func isLexicallyUnder(dir, path string) bool {
	if !filepath.IsAbs(path) || !filepath.IsAbs(dir) {
		return false
	}
	rel, err := filepath.Rel(filepath.Clean(dir), filepath.Clean(path))
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// thumbnailHash identifies a frame by source path, mtime, size and offset.
// The disk file, memory LRU entry and ETag all derive from it.
func thumbnailHash(videoPath string, videoStat os.FileInfo, offsetSec *int) string {
	key := make([]byte, 0, len(videoPath)+64)
	key = append(key, videoPath...)
	key = append(key, ':')
	key = strconv.AppendInt(key, videoStat.ModTime().UnixNano(), 10)
	key = append(key, ':')
	key = strconv.AppendInt(key, videoStat.Size(), 10)
	if offsetSec != nil {
		key = append(key, ":t="...)
		key = strconv.AppendInt(key, int64(*offsetSec), 10)
	}
	sum := sha256.Sum256(key)
	return hex.EncodeToString(sum[:])
}

func thumbnailETag(hash string) string {
	return `"` + hash[:16] + `"`
}

// etagMatches reports whether an If-None-Match header lists etag (weak or strong).
func etagMatches(ifNoneMatch, etag string) bool {
	if ifNoneMatch == "" {
		return false
	}
	for _, candidate := range strings.Split(ifNoneMatch, ",") {
		candidate = strings.TrimSpace(candidate)
		if candidate == "*" || strings.TrimPrefix(candidate, "W/") == etag {
			return true
		}
	}
	return false
}

func thumbnailFailedRecently(hash string) bool {
	_, ok := thumbnailFailed.Get(hash)
	return ok
}

// HandleGetVideoThumbnail ...
//
//	@summary extract a thumbnail from a video file.
//	@desc Extracts a frame from a video file at approximately 5 minutes (or 25% if shorter)
//	@desc and caches it as a JPEG. Returns the cached image on subsequent requests.
//	@route /api/v1/video-thumbnail [GET]
func (h *Handler) HandleGetVideoThumbnail(c echo.Context) error {
	videoPath := c.QueryParam("path")
	if videoPath == "" {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("path parameter is required"))
	}

	if strings.HasPrefix(videoPath, "gdrive://") {
		if h.App.DriveService == nil || !h.App.DriveService.IsEnabled() {
			return h.RespondWithCodeError(c, http.StatusNotFound, errors.New("google drive integration is not active"))
		}
		return h.serveDriveThumbnail(c, videoPath)
	}

	// Prevent path traversal: ensure the path belongs to one of the configured library paths
	libraryPaths, err := h.App.Database.GetAllLibraryPathsFromSettings()
	if err != nil {
		return h.RespondWithCodeError(c, http.StatusInternalServerError, errors.New("failed to retrieve library paths"))
	}

	// La allowlist va antes de cualquier acceso al disco: si no, el 404/403
	// revelaba qué rutas existen, y una ruta UNC (\\host\share) disparaba un
	// acceso SMB. isLexicallyUnder no toca el filesystem; IsFileUnderDir sí
	// (resuelve symlinks), por eso va segundo.
	isPathAllowed := false
	for _, libPath := range libraryPaths {
		if isLexicallyUnder(libPath, videoPath) && util.IsFileUnderDir(libPath, videoPath) {
			isPathAllowed = true
			break
		}
	}

	if !isPathAllowed {
		return h.RespondWithCodeError(c, http.StatusForbidden, errors.New("access denied to the requested file path"))
	}

	videoStat, err := os.Stat(videoPath)
	if err != nil {
		if os.IsNotExist(err) {
			return h.RespondWithCodeError(c, http.StatusNotFound, errors.New("video file not found"))
		}
		return h.RespondWithCodeError(c, http.StatusInternalServerError, err)
	}

	var offsetSec *int
	if tParam := c.QueryParam("t"); tParam != "" {
		if sec, parseErr := strconv.Atoi(tParam); parseErr == nil && sec >= 0 {
			offsetSec = &sec
		}
	}

	hash := thumbnailHash(videoPath, videoStat, offsetSec)
	eTag := thumbnailETag(hash)
	cacheControl := thumbnailCacheControlDefault
	if c.QueryParam("v") != "" {
		cacheControl = thumbnailCacheControlImmutable
	}
	// Only on successful responses: an error must never be cached by the browser.
	setCacheHeaders := func() {
		header := c.Response().Header()
		header.Set("ETag", eTag)
		header.Set("Cache-Control", cacheControl)
	}

	// 1. Revalidation: the ETag derives from the source file, so it is known before
	// touching memory or disk.
	if etagMatches(c.Request().Header.Get("If-None-Match"), eTag) {
		setCacheHeaders()
		return c.NoContent(http.StatusNotModified)
	}

	// 2. Memory LRU
	if imgBytes, found := h.App.ThumbnailCache.Get(hash); found {
		setCacheHeaders()
		return c.Blob(http.StatusOK, "image/jpeg", imgBytes)
	}

	// 3. Disk, generating it on a cold cache
	ensuredFile, err := h.ensureThumbnailFile(c.Request().Context(), videoPath, hash, offsetSec)
	if err != nil {
		if errors.Is(err, errThumbnailUnavailable) {
			return h.RespondWithCodeError(c, http.StatusNotFound, err)
		}
		return h.RespondWithCodeError(c, http.StatusInternalServerError, fmt.Errorf("failed to extract thumbnail"))
	}

	imgBytes, readErr := os.ReadFile(ensuredFile)
	if readErr != nil {
		return h.RespondWithCodeError(c, http.StatusInternalServerError, readErr)
	}

	if fileStat, statErr := os.Stat(ensuredFile); statErr == nil {
		cache.TouchDiskCacheIfOlder(ensuredFile, fileStat, thumbnailTouchMinAge)
	}
	h.App.ThumbnailCache.Set(hash, imgBytes)
	setCacheHeaders()
	return c.Blob(http.StatusOK, "image/jpeg", imgBytes)
}

// EnsureThumbnailWithContext generates or returns the cached thumbnail path with context cancellation support.
func (h *Handler) EnsureThumbnailWithContext(parentCtx context.Context, videoPath string) (string, error) {
	return h.EnsureThumbnailWithOffset(parentCtx, videoPath, nil)
}

// EnsureThumbnailWithOffset generates or returns the cached thumbnail path at an optional second offset.
func (h *Handler) EnsureThumbnailWithOffset(parentCtx context.Context, videoPath string, offsetSec *int) (string, error) {
	if parentCtx.Err() != nil {
		return "", parentCtx.Err()
	}

	videoStat, err := os.Stat(videoPath)
	if err != nil {
		return "", err
	}

	return h.ensureThumbnailFile(parentCtx, videoPath, thumbnailHash(videoPath, videoStat, offsetSec), offsetSec)
}

// ensureThumbnailFile returns the disk path of the thumbnail identified by hash, extracting
// it with ffmpeg when missing. parentCtx only bounds how long the caller waits: the
// extraction itself is shared and keeps running if that caller goes away.
func (h *Handler) ensureThumbnailFile(parentCtx context.Context, videoPath string, hash string, offsetSec *int) (string, error) {
	cacheDir := filepath.Join(h.App.Config.Cache.Dir, "thumbnails")
	if err := os.MkdirAll(cacheDir, 0755); err != nil {
		return "", err
	}
	cacheFile := filepath.Join(cacheDir, hash+".jpg")

	// 1. Check if cache file already exists
	if _, err := os.Stat(cacheFile); err == nil {
		return cacheFile, nil
	}

	if parentCtx.Err() != nil {
		return "", parentCtx.Err()
	}
	if thumbnailFailedRecently(hash) {
		return "", errThumbnailUnavailable
	}

	// Cold cache: generate via FFMpeg with singleflight deduplication.
	flight := thumbnailSingleFlight.DoChan(hash, func() (interface{}, error) {
		// Double check if created while waiting
		if _, err := os.Stat(cacheFile); err == nil {
			return cacheFile, nil
		}

		// Detached from the request: other callers may be waiting on this flight, and a
		// viewer scrolling past the tile must not kill the extraction for everyone.
		baseCtx := context.WithoutCancel(parentCtx)

		queueCtx, cancelQueue := context.WithTimeout(baseCtx, thumbnailQueueTimeout)
		defer cancelQueue()
		select {
		case thumbnailGenSem <- struct{}{}:
			defer func() { <-thumbnailGenSem }()
		case <-queueCtx.Done():
			return nil, queueCtx.Err()
		}
		// Catalogue thumbnails share the short-preview budget with seek frames.
		// Cached responses above never wait here. Live playback can still proceed,
		// while only one low-priority frame extraction runs across these paths.
		release, err := resourcebudget.Shared.Preview(queueCtx)
		if err != nil {
			return nil, err
		}
		defer release()

		var customFfmpeg, customFfprobe string
		if settings := h.App.MediastreamSettingsSnapshot(); settings != nil {
			customFfmpeg = settings.FfmpegPath
			customFfprobe = settings.FfprobePath
		}
		ffmpegPath := ffmpegutil.ResolveFFmpegPath(h.App.Config.Cache.Dir, customFfmpeg)
		ffprobePath := ffmpegutil.ResolveFFprobePath(h.App.Config.Cache.Dir, customFfprobe)

		var seekTime string
		if offsetSec != nil {
			seekTime = formatSeekTimestamp(time.Duration(*offsetSec) * time.Second)
		} else {
			seekTime = getSeekTimestamp(baseCtx, ffprobePath, videoPath)
		}

		ctx, cancel := context.WithTimeout(baseCtx, 15*time.Second)
		defer cancel()

		// Debe terminar en .jpg: ffmpeg elige el muxer por la extension y con ".tmp" falla
		// ("Unable to choose an output format"). ".tmp" sigue en el nombre para PruneDirectory.
		tmpCacheFile := fmt.Sprintf("%s.%d.tmp.jpg", cacheFile, time.Now().UnixNano())
		cmd := util.NewCmdCtxLowPriority(
			ctx,
			ffmpegPath,
			"-nostdin",
			"-threads", "1",
			"-ss", seekTime,
			"-i", videoPath,
			"-an", "-sn", "-dn",
			"-vframes", "1",
			"-q:v", "5",
			"-vf", "scale=480:-2",
			"-filter_threads", "1",
			"-threads", "1",
			"-y",
			tmpCacheFile,
		)

		if out, err := cmd.CombinedOutput(); err != nil {
			_ = os.Remove(tmpCacheFile)
			thumbnailFailed.SetT(hash, true, thumbnailFailedTTL)
			h.App.Logger.Error().Err(err).Str("path", videoPath).Str("output", string(out)).Msg("thumbnail: failed to extract frame")
			return nil, err
		}

		if err := os.Rename(tmpCacheFile, cacheFile); err != nil {
			_ = os.Remove(tmpCacheFile)
			return nil, err
		}

		return cacheFile, nil
	})

	select {
	case res := <-flight:
		if res.Err != nil {
			return "", res.Err
		}
		return cacheFile, nil
	case <-parentCtx.Done():
		return "", parentCtx.Err()
	}
}

// clearThumbnailFailures forgets failed extractions, e.g. after a manual cache purge.
func clearThumbnailFailures() {
	thumbnailFailed.Clear()
	driveThumbMissing.Clear()
}

func formatSeekTimestamp(dur time.Duration) string {
	hours := int(dur.Hours())
	minutes := int(dur.Minutes()) % 60
	seconds := int(dur.Seconds()) % 60
	return fmt.Sprintf("%02d:%02d:%02d", hours, minutes, seconds)
}

// getSeekTimestamp returns the timestamp to seek to for thumbnail extraction.
// Targets 5 minutes, or 25% of duration if the video is shorter than 5 minutes.
func getSeekTimestamp(parentCtx context.Context, ffprobePath, videoPath string) string {
	ctx, cancel := context.WithTimeout(parentCtx, 5*time.Second)
	defer cancel()

	cmd := util.NewCmdCtx(
		ctx,
		ffprobePath,
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		videoPath,
	)

	output, err := cmd.Output()
	if err != nil {
		return "00:05:00" // fallback to 5 minutes
	}

	durationStr := strings.TrimSpace(string(output))
	var durationSec float64
	if _, err := fmt.Sscanf(durationStr, "%f", &durationSec); err != nil {
		return "00:05:00"
	}

	targetSec := 300.0 // 5 minutes
	if durationSec < 300 {
		targetSec = durationSec * 0.25
	}

	return formatSeekTimestamp(time.Duration(targetSec * float64(time.Second)))
}
