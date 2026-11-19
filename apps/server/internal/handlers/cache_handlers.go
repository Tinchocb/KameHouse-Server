package handlers

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/labstack/echo/v4"
	"golang.org/x/sync/singleflight"
	"kamehouse/internal/mediastream/storyboard"
)

var (
	isThumbnailWarming atomic.Bool
	warmingCancel      context.CancelFunc
	warmingMu          sync.Mutex
	warmingTotal       atomic.Int64
	warmingProcessed   atomic.Int64
	warmingGenerated   atomic.Int64
	warmingSkipped     atomic.Int64
)

// WarmingProgress tracks active thumbnail generation progress.
type WarmingProgress struct {
	Total     int64 `json:"total"`
	Processed int64 `json:"processed"`
	Generated int64 `json:"generated"`
	Skipped   int64 `json:"skipped"`
}

// CacheStatsResponse contains runtime memory and disk metrics for all caches.
type CacheStatsResponse struct {
	Thumbnails struct {
		MemoryHits     uint64 `json:"memoryHits"`
		MemoryMisses   uint64 `json:"memoryMisses"`
		MemoryCount    int    `json:"memoryCount"`
		MemoryMaxItems int    `json:"memoryMaxItems"`
		MemoryBytes    int64  `json:"memoryBytes"`
		DiskSizeBytes  int64  `json:"diskSizeBytes"`
		DiskItemCount  int    `json:"diskItemCount"`
		DiskMaxSizeMB  int64  `json:"diskMaxSizeMB"`
	} `json:"thumbnails"`
	Videofiles struct {
		DiskSizeBytes int64 `json:"diskSizeBytes"`
	} `json:"videofiles"`
	Keyframes struct {
		DiskSizeBytes int64 `json:"diskSizeBytes"`
		DiskItemCount int   `json:"diskItemCount"`
	} `json:"keyframes"`
	Fingerprints struct {
		DiskSizeBytes int64 `json:"diskSizeBytes"`
		DiskItemCount int   `json:"diskItemCount"`
	} `json:"fingerprints"`
	Storyboards struct {
		DiskSizeBytes int64 `json:"diskSizeBytes"`
		DiskItemCount int   `json:"diskItemCount"`
	} `json:"storyboards"`
	Images struct {
		DiskSizeBytes int64 `json:"diskSizeBytes"`
		DiskItemCount int   `json:"diskItemCount"`
	} `json:"images"`
	// DriveBlocks: bloques de archivos de Google Drive guardados en disco.
	DriveBlocks struct {
		DiskSizeBytes int64 `json:"diskSizeBytes"`
		DiskItemCount int   `json:"diskItemCount"`
	} `json:"driveBlocks"`
	TotalDiskSizeBytes int64           `json:"totalDiskSizeBytes"`
	IsWarming          bool            `json:"isWarming"`
	WarmingProgress    WarmingProgress `json:"warmingProgress"`
}

func calcDirStats(dirPath string) (int64, int) {
	var size int64
	var count int
	entries, err := os.ReadDir(dirPath)
	if err != nil {
		return 0, 0
	}
	for _, e := range entries {
		if !e.IsDir() {
			if info, err := e.Info(); err == nil {
				size += info.Size()
				count++
			}
		}
	}
	return size, count
}

func clearDirFiles(dirPath string) (int64, int) {
	var freedBytes int64
	var freedCount int
	entries, err := os.ReadDir(dirPath)
	if err != nil {
		return 0, 0
	}
	for _, e := range entries {
		if !e.IsDir() {
			fullPath := filepath.Join(dirPath, e.Name())
			if info, err := e.Info(); err == nil {
				if err := os.Remove(fullPath); err == nil {
					freedBytes += info.Size()
					freedCount++
				}
			}
		}
	}
	return freedBytes, freedCount
}

// cacheDiskStatsTTL acota la antigüedad de las medidas de disco compartidas. Las medidas en vivo
// (memoria, calentamiento) no pasan por aqui.
const cacheDiskStatsTTL = 5 * time.Second

type (
	cacheDirUsage struct {
		size  int64
		count int
	}

	// cacheDiskStats son las medidas de disco de HandleGetCacheStats.
	cacheDiskStats struct {
		thumbnails, keyframes, fingerprints, images, storyboards, driveBlocks cacheDirUsage
		videofiles                                                            int64
	}
)

var (
	cacheDiskStatsMu    sync.Mutex
	cacheDiskStatsGen   uint64 // sube al invalidar: una medida en curso no publica su resultado
	cacheDiskStatsDir   string
	cacheDiskStatsAt    time.Time
	cacheDiskStatsValue cacheDiskStats
	cacheDiskStatsOK    bool
	cacheDiskStatsGroup singleflight.Group
)

// cachedCacheDiskStats devuelve la medida de dir si tiene menos de cacheDiskStatsTTL. Si no, un
// unico recorrido (measure) sirve a todas las consultas que llegan mientras dura.
func cachedCacheDiskStats(dir string, measure func() cacheDiskStats) cacheDiskStats {
	cacheDiskStatsMu.Lock()
	gen := cacheDiskStatsGen
	if cacheDiskStatsOK && cacheDiskStatsDir == dir && time.Since(cacheDiskStatsAt) < cacheDiskStatsTTL {
		v := cacheDiskStatsValue
		cacheDiskStatsMu.Unlock()
		return v
	}
	cacheDiskStatsMu.Unlock()

	key := fmt.Sprintf("%s#%d", dir, gen)
	v, _, _ := cacheDiskStatsGroup.Do(key, func() (any, error) {
		s := measure()
		cacheDiskStatsMu.Lock()
		if cacheDiskStatsGen == gen {
			cacheDiskStatsDir, cacheDiskStatsAt, cacheDiskStatsValue, cacheDiskStatsOK = dir, time.Now(), s, true
		}
		cacheDiskStatsMu.Unlock()
		return s, nil
	})
	return v.(cacheDiskStats)
}

// invalidateCacheDiskStats descarta la medida compartida: tras una limpieza, la siguiente consulta
// vuelve a recorrer el disco.
func invalidateCacheDiskStats() {
	cacheDiskStatsMu.Lock()
	cacheDiskStatsGen++
	cacheDiskStatsOK = false
	cacheDiskStatsMu.Unlock()
}

// measureCacheDiskStats recorre las carpetas de cache. Usar cachedCacheDiskStats en las consultas.
func (h *Handler) measureCacheDiskStats() cacheDiskStats {
	dir := h.App.Config.Cache.Dir
	var s cacheDiskStats
	s.thumbnails.size, s.thumbnails.count = calcDirStats(filepath.Join(dir, "thumbnails"))
	if h.App.FileCacher != nil {
		s.videofiles, _ = h.App.FileCacher.GetMediastreamVideoFilesTotalSize()
	}
	s.keyframes.size, s.keyframes.count = calcDirStats(filepath.Join(dir, "keyframes"))
	s.fingerprints.size, s.fingerprints.count = calcDirStats(filepath.Join(dir, "skipdetect", "fp"))
	s.images.size, s.images.count = calcDirStats(filepath.Join(dir, "images"))
	s.storyboards.size, s.storyboards.count = calcDirStats(filepath.Join(dir, "storyboards"))
	if cache := h.driveBlockCache(); cache != nil {
		s.driveBlocks.size, s.driveBlocks.count = cache.Stats()
	}
	return s
}

// HandleGetCacheStats returns memory and disk usage metrics for the system caches.
//
//	@summary returns cache statistics
//	@route /api/v1/system/cache/stats [GET]
//	@returns handlers.CacheStatsResponse
func (h *Handler) HandleGetCacheStats(c echo.Context) error {
	var resp CacheStatsResponse

	// 1. Thumbnail Memory Cache Stats
	if h.App.ThumbnailCache != nil {
		hits, misses, count := h.App.ThumbnailCache.Stats()
		resp.Thumbnails.MemoryHits = hits
		resp.Thumbnails.MemoryMisses = misses
		resp.Thumbnails.MemoryCount = count
		resp.Thumbnails.MemoryBytes = h.App.ThumbnailCache.BytesUsed()
	}
	resp.Thumbnails.MemoryMaxItems = h.App.Config.Cache.Thumbnails.MemoryMaxItems
	resp.Thumbnails.DiskMaxSizeMB = h.App.Config.Cache.Thumbnails.DiskMaxSizeMB

	// 2-7. Medidas de disco: recorren carpetas enteras (una llamada por archivo). La pantalla de
	// Sistema las pide cada 1,5 s durante el calentamiento, asi que las consultas cercanas comparten una.
	disk := cachedCacheDiskStats(h.App.Config.Cache.Dir, h.measureCacheDiskStats)
	resp.Thumbnails.DiskSizeBytes, resp.Thumbnails.DiskItemCount = disk.thumbnails.size, disk.thumbnails.count
	resp.Videofiles.DiskSizeBytes = disk.videofiles
	resp.Keyframes.DiskSizeBytes, resp.Keyframes.DiskItemCount = disk.keyframes.size, disk.keyframes.count
	resp.Fingerprints.DiskSizeBytes, resp.Fingerprints.DiskItemCount = disk.fingerprints.size, disk.fingerprints.count
	resp.Images.DiskSizeBytes, resp.Images.DiskItemCount = disk.images.size, disk.images.count
	resp.Storyboards.DiskSizeBytes, resp.Storyboards.DiskItemCount = disk.storyboards.size, disk.storyboards.count
	resp.DriveBlocks.DiskSizeBytes, resp.DriveBlocks.DiskItemCount = disk.driveBlocks.size, disk.driveBlocks.count

	resp.TotalDiskSizeBytes = resp.Thumbnails.DiskSizeBytes + resp.Videofiles.DiskSizeBytes + resp.Keyframes.DiskSizeBytes + resp.Fingerprints.DiskSizeBytes + resp.Images.DiskSizeBytes + resp.Storyboards.DiskSizeBytes + resp.DriveBlocks.DiskSizeBytes
	resp.IsWarming = isThumbnailWarming.Load()
	resp.WarmingProgress = WarmingProgress{
		Total:     warmingTotal.Load(),
		Processed: warmingProcessed.Load(),
		Generated: warmingGenerated.Load(),
		Skipped:   warmingSkipped.Load(),
	}

	return h.RespondWithData(c, resp)
}

// HandleClearSystemCache clears disk caches and memory caches according to target.
// Supports target: "thumbnails", "videofiles", "keyframes", "fingerprints", "images", "metadata", "storyboards", "drive" or "all" (default).
// "all" does not clear the Drive block cache ("drive"): refilling it spends Drive's daily download quota.
//
//	@summary clears system and thumbnail caches
//	@route /api/v1/system/cache/clear [POST]
//	@returns map[string]interface{}
func (h *Handler) HandleClearSystemCache(c echo.Context) error {
	target := c.QueryParam("target")
	if target == "" {
		target = "all"
	}

	h.App.Logger.Info().Str("target", target).Msg("cache: Manual cache purge requested")
	// Al terminar, también en los errores: una consulta concurrente no debe reutilizar tamaños anteriores al borrado.
	defer invalidateCacheDiskStats()

	var freedBytes int64
	var freedCount int

	thumbnailDir := filepath.Join(h.App.Config.Cache.Dir, "thumbnails")
	keyframeDir := filepath.Join(h.App.Config.Cache.Dir, "keyframes")
	fpDir := filepath.Join(h.App.Config.Cache.Dir, "skipdetect", "fp")
	imgDir := filepath.Join(h.App.Config.Cache.Dir, "images")

	// 1. Thumbnails
	if target == "all" || target == "thumbnails" {
		if h.App.ThumbnailCache != nil {
			h.App.ThumbnailCache.Purge()
		}
		clearThumbnailFailures()
		fb, fc := clearDirFiles(thumbnailDir)
		freedBytes += fb
		freedCount += fc
	}

	// 2. Mediastream Videofiles
	if target == "all" || target == "videofiles" {
		if h.App.FileCacher != nil {
			vfSize, _ := h.App.FileCacher.GetMediastreamVideoFilesTotalSize()
			if err := h.App.FileCacher.ClearMediastreamVideoFiles(); err == nil {
				freedBytes += vfSize
			}
		}
	}

	// 3. Keyframes
	if target == "all" || target == "keyframes" {
		fb, fc := clearDirFiles(keyframeDir)
		freedBytes += fb
		freedCount += fc
	}

	// 4. Skipdetect Fingerprints
	if target == "all" || target == "fingerprints" {
		fb, fc := clearDirFiles(fpDir)
		freedBytes += fb
		freedCount += fc
	}

	// 4b. Image-proxy
	if target == "all" || target == "images" {
		if shelfImageProxy != nil {
			shelfImageProxy.PurgeMemoryCache()
		}
		fb, fc := clearDirFiles(imgDir)
		freedBytes += fb
		freedCount += fc
	}

	// 4c. Bloques de Drive: solo a pedido explícito ("all" no los toca). Volver
	// a llenarla gasta la cuota diaria de descarga de Drive que la caché cuida.
	if target == "drive" {
		if cache := h.driveBlockCache(); cache != nil {
			fb, fc := cache.Clear()
			freedBytes += fb
			freedCount += fc
		}
	}

	if target == "all" || target == "storyboards" {
		fb, fc, err := storyboard.Clear(c.Request().Context(), h.App.Config.Cache.Dir)
		if err != nil {
			return h.RespondWithError(c, err)
		}
		freedBytes += fb
		freedCount += fc
	}
	// 5. Metadata
	if target == "all" || target == "metadata" {
		deleted, err := h.clearProviderMetadata(c.Request().Context())
		if err != nil {
			return h.RespondWithError(c, err)
		}
		freedCount += int(deleted)
	}

	h.App.Logger.Info().
		Str("target", target).
		Int64("freedBytes", freedBytes).
		Int("freedCount", freedCount).
		Msg("cache: Cache purge complete")

	return h.RespondWithData(c, map[string]interface{}{
		"success":    true,
		"target":     target,
		"freedBytes": freedBytes,
		"freedCount": freedCount,
	})
}

// HandleWarmThumbnailCache triggers or cancels a controlled worker pool to pre-generate thumbnails for local files.
//
//	@summary pre-generates thumbnails in background or cancels running operation
//	@route /api/v1/cache/thumbnails/warm [POST]
//	@returns map[string]interface{}
func (h *Handler) HandleWarmThumbnailCache(c echo.Context) error {
	action := c.QueryParam("action")
	if action == "" {
		var req struct {
			Action string `json:"action"`
		}
		if err := c.Bind(&req); err != nil {
			return h.RespondWithCodeError(c, 400, err)
		}
		action = req.Action
	}

	if action == "cancel" {
		warmingMu.Lock()
		defer warmingMu.Unlock()
		if isThumbnailWarming.Load() && warmingCancel != nil {
			warmingCancel()
			h.App.Logger.Info().Msg("cache: Thumbnail warming cancellation requested")
			return h.RespondWithData(c, map[string]interface{}{
				"status":  "cancelling",
				"message": "Cancelando pre-generación de miniaturas",
			})
		}
		return h.RespondWithData(c, map[string]interface{}{
			"status":  "idle",
			"message": "No hay pre-generación en curso",
		})
	}

	started, totalFiles, err := h.startThumbnailWarm(thumbnailWarmWorkers(), false)
	if err != nil {
		return h.RespondWithError(c, err)
	}
	if !started {
		return h.RespondWithData(c, map[string]interface{}{
			"status":  "already_running",
			"message": "La pre-generación de miniaturas ya está en curso",
			"progress": WarmingProgress{
				Total:     warmingTotal.Load(),
				Processed: warmingProcessed.Load(),
				Generated: warmingGenerated.Load(),
				Skipped:   warmingSkipped.Load(),
			},
		})
	}

	return h.RespondWithData(c, map[string]interface{}{
		"status":     "started",
		"totalFiles": totalFiles,
	})
}
