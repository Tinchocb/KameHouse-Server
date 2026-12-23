package handlers

import (
	"context"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"kamehouse/internal/database/models"
	"kamehouse/internal/mediastream/cassette"
	"kamehouse/internal/util"

	"github.com/labstack/echo/v4"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/process"
)

type AdminTranscodeStatsResponse struct {
	TranscoderInitialized bool                   `json:"transcoderInitialized"`
	Governor              cassette.GovernorStats `json:"governor"`
	PreTranscodeQueue     int                    `json:"preTranscodeQueue"`
	System                SystemStats            `json:"system"`
	GPU                   *GPUStats              `json:"gpu"`
}

type SystemStats struct {
	CPUPercent  float64 `json:"cpuPercent"`
	MemoryUsed  uint64  `json:"memoryUsed"`
	MemoryTotal uint64  `json:"memoryTotal"`
}

type GPUStats struct {
	Utilization int `json:"utilization"`
	Encoder     int `json:"encoder"`
	MemoryUsed  int `json:"memoryUsed"`
	MemoryTotal int `json:"memoryTotal"`
}

type AdminLibraryStatsResponse struct {
	TotalLocalFiles int64 `json:"totalLocalFiles"`
	TotalMedia      int64 `json:"totalMedia"`
}

// HandleGetTranscodeStats returns realtime transcoder and system stats.
//
//	@summary returns realtime transcoder and system stats.
//	@route /api/v1/admin/transcode-stats [GET]
//	@returns handlers.AdminTranscodeStatsResponse
func (h *Handler) HandleGetTranscodeStats(c echo.Context) error {
	res := AdminTranscodeStatsResponse{}

	if h.App.MediastreamRepository != nil {
		if gov, ok := h.App.MediastreamRepository.TranscoderStats(); ok {
			res.TranscoderInitialized = true
			res.Governor = gov
		}

		if pre, ok := h.App.MediastreamRepository.PreTranscoder(); ok {
			res.PreTranscodeQueue = pre.QueueLength()
		}
	}

	// App-only CPU, RAM & descendant PIDs (server + active ffmpeg/ffprobe children)
	appStats, appPIDs := getAppResourceStats()
	res.System.CPUPercent = appStats.CPUPercent
	res.System.MemoryUsed = appStats.MemoryUsed
	if v, err := mem.VirtualMemory(); err == nil {
		res.System.MemoryTotal = v.Total
	}

	// GPU stats filtered to app PIDs
	res.GPU = getAppGPUStats(c.Request().Context(), appPIDs)

	return h.RespondWithData(c, res)
}

// HandleGetLibraryStats returns library counts.
//
//	@summary returns library counts.
//	@route /api/v1/admin/library-stats [GET]
//	@returns handlers.AdminLibraryStatsResponse
func (h *Handler) HandleGetLibraryStats(c echo.Context) error {
	if h.App == nil || h.App.Database == nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "database not available")
	}

	reqCtx := c.Request().Context()
	gdb := h.App.Database.Gorm().WithContext(reqCtx)

	var totalLocalFiles int64
	if err := gdb.Model(&models.LocalFile{}).Count(&totalLocalFiles).Error; err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
	}

	var totalMedia int64
	if err := gdb.Model(&models.LibraryMedia{}).Count(&totalMedia).Error; err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, err.Error())
	}

	return h.RespondWithData(c, AdminLibraryStatsResponse{
		TotalLocalFiles: totalLocalFiles,
		TotalMedia:      totalMedia,
	})
}

var (
	appProcMu    sync.Mutex
	appProcCache = make(map[int32]*process.Process)
)

func collectDescendantPIDs(root *process.Process, out map[int32]*process.Process) {
	children, err := root.Children()
	if err != nil {
		return
	}
	for _, ch := range children {
		if ch == nil || ch.Pid <= 0 {
			continue
		}
		if _, exists := out[ch.Pid]; exists {
			continue
		}
		out[ch.Pid] = ch
		collectDescendantPIDs(ch, out)
	}
}

func getAppResourceStats() (SystemStats, map[int32]struct{}) {
	var stats SystemStats
	pids := make(map[int32]struct{})

	rootPID := int32(os.Getpid())
	numCPU := runtime.NumCPU()
	if numCPU < 1 {
		numCPU = 1
	}

	appProcMu.Lock()
	defer appProcMu.Unlock()

	root, ok := appProcCache[rootPID]
	if !ok {
		var err error
		root, err = process.NewProcess(rootPID)
		if err != nil {
			return stats, pids
		}
	}

	live := map[int32]*process.Process{rootPID: root}
	collectDescendantPIDs(root, live)

	// Prune exited child processes from cache.
	for pid := range appProcCache {
		if _, alive := live[pid]; !alive {
			delete(appProcCache, pid)
		}
	}

	var totalCPUPercent float64
	for pid, scanned := range live {
		pids[pid] = struct{}{}

		cached, wasCached := appProcCache[pid]
		p := scanned
		if wasCached {
			p = cached
		} else {
			appProcCache[pid] = p
		}

		if memInfo, err := p.MemoryInfo(); err == nil && memInfo != nil {
			stats.MemoryUsed += memInfo.RSS
		}

		if wasCached {
			if pct, err := p.CPUPercent(); err == nil {
				totalCPUPercent += pct / float64(numCPU)
			}
		} else {
			if times, err := p.Times(); err == nil && times != nil {
				if createMs, err := p.CreateTime(); err == nil && createMs > 0 {
					elapsed := time.Since(time.UnixMilli(createMs)).Seconds()
					if elapsed > 0.1 {
						totalCPUPercent += ((times.User + times.System) / (elapsed * float64(numCPU))) * 100
					}
				}
			}
			_, _ = p.CPUPercent()
		}
	}

	if totalCPUPercent < 0 {
		totalCPUPercent = 0
	} else if totalCPUPercent > 100 {
		totalCPUPercent = 100
	}
	stats.CPUPercent = totalCPUPercent

	return stats, pids
}

func getAppGPUStats(parentCtx context.Context, appPIDs map[int32]struct{}) *GPUStats {
	ctx, cancel := context.WithTimeout(parentCtx, 2*time.Second)
	defer cancel()

	totalCmd := util.NewCmdCtx(ctx, "nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits")
	totalOut, err := totalCmd.Output()
	if err != nil {
		return nil
	}

	totalLines := strings.Split(strings.TrimSpace(string(totalOut)), "\n")
	if len(totalLines) == 0 {
		return nil
	}
	totalMem := parseGPUInt(totalLines[0])
	if totalMem <= 0 {
		return nil
	}

	gpu := &GPUStats{
		MemoryTotal: totalMem,
	}

	if len(appPIDs) == 0 {
		return gpu
	}

	pmonCtx, pmonCancel := context.WithTimeout(parentCtx, 2*time.Second)
	defer pmonCancel()
	if pmonOut, err := util.NewCmdCtx(pmonCtx, "nvidia-smi", "pmon", "-c", "1").Output(); err == nil {
		for _, line := range strings.Split(string(pmonOut), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				continue
			}
			fields := strings.Fields(trimmed)
			if len(fields) < 6 {
				continue
			}
			pid := int32(parseGPUInt(fields[1]))
			if _, ok := appPIDs[pid]; !ok {
				continue
			}
			gpu.Utilization += parseGPUInt(fields[3])
			gpu.Encoder += parseGPUInt(fields[5])
		}
	}

	appsCtx, appsCancel := context.WithTimeout(parentCtx, 2*time.Second)
	defer appsCancel()
	if appsOut, err := util.NewCmdCtx(appsCtx, "nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits").Output(); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(appsOut)), "\n") {
			parts := strings.Split(line, ",")
			if len(parts) < 2 {
				continue
			}
			pid := int32(parseGPUInt(parts[0]))
			if _, ok := appPIDs[pid]; !ok {
				continue
			}
			gpu.MemoryUsed += parseGPUInt(parts[1])
		}
	}

	if gpu.Utilization > 100 {
		gpu.Utilization = 100
	}
	if gpu.Encoder > 100 {
		gpu.Encoder = 100
	}

	return gpu
}

func parseGPUInt(s string) int {
	s = strings.TrimSpace(s)
	val, err := strconv.Atoi(s)
	if err != nil {
		return 0
	}
	return val
}
