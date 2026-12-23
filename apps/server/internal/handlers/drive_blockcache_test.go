package handlers

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"

	"kamehouse/internal/core"
)

func TestDriveBlockCacheOpensNonBlockingAndTrimsInBackground(t *testing.T) {
	t.Setenv("KAMEHOUSE_DRIVE_CACHE_RESERVE_MB", "0")

	cacheRoot := t.TempDir()
	blocksDir := filepath.Join(cacheRoot, "drive-blocks")
	require.NoError(t, os.MkdirAll(blocksDir, 0o755))

	// Create 3 files totaling 3 MB while setting max cache size to 1 MB.
	// Note: 1 MB is smaller than config's 64 MB validation floor, which only runs
	// on config load; Handler multiplies DiskMaxSizeMB << 20 directly.
	for i, name := range []string{"a.blk", "b.blk", "c.blk"} {
		p := filepath.Join(blocksDir, name)
		require.NoError(t, os.WriteFile(p, make([]byte, 1<<20), 0o600))
		ts := time.Now().Add(-time.Duration(10-i) * time.Minute)
		_ = os.Chtimes(p, ts, ts)
	}

	logger := zerolog.Nop()
	cfg := &core.Config{}
	cfg.Cache.Dir = cacheRoot
	cfg.Cache.Drive.DiskMaxSizeMB = 1

	app := &core.App{
		CoreServices: core.CoreServices{
			Config: cfg,
			Logger: &logger,
		},
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		app.Cleanup(ctx)
	})

	h := &Handler{App: app}
	cache := h.driveBlockCache()
	require.NotNil(t, cache)
	require.Same(t, cache, h.driveBlockCache())

	// Wait for the background SyncUsage started by driveBlockCache to finish trimming.
	deadline := time.Now().Add(3 * time.Second)
	for {
		size, _ := cache.Stats()
		if size <= 1<<20 && cache.WaitIdle(50*time.Millisecond) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("background SyncUsage did not trim cache within timeout (size=%d)", size)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
