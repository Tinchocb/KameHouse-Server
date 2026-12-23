package drive

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestOpenBlockCacheDoesNotBlockPlaybackDuringInitialScan(t *testing.T) {
	dir := t.TempDir()
	// Pre-populate disk with blocks exceeding maxBytes and one cached file.
	for i, name := range []string{"old1.blk", "old2.blk"} {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, make([]byte, 1000), 0o600); err != nil {
			t.Fatal(err)
		}
		ts := time.Now().Add(-time.Duration(10-i) * time.Minute)
		_ = os.Chtimes(p, ts, ts)
	}

	c, err := OpenBlockCache(dir, 100, 1500)
	if err != nil {
		t.Fatal(err)
	}
	c.freeBytes = func(string) (uint64, error) { return blockCacheDiskReserve + 1<<20, nil }
	t.Cleanup(func() { waitIdle(t, c) })

	// OpenBlockCache must NOT have walked or trimmed yet.
	if size, blocks := c.Stats(); size != 2000 || blocks != 2 {
		t.Fatalf("OpenBlockCache trimmed synchronously: size=%d blocks=%d", size, blocks)
	}

	// Simulate a slow cold-HDD walk inside SyncUsage.
	scanStarted := make(chan struct{})
	releaseScan := make(chan struct{})
	c.dirSizeFn = func(ctx context.Context, d string, aborted func() bool) (int64, error) {
		close(scanStarted)
		select {
		case <-releaseScan:
		case <-ctx.Done():
			return 0, ctx.Err()
		}
		return dirSizeContext(ctx, d, aborted)
	}

	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		c.SyncUsage(context.Background())
	}()

	select {
	case <-scanStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not start")
	}

	// While the cold HDD walk is still in progress:
	// 1. ValidateRevision must not block.
	// 2. Reading an uncached file (setFileMetaGeneration + download + stream) must not block.
	f := &cacheUpstream{data: []byte("0123456789")}
	c.ValidateRevision("liveFile", 10, "rev1")
	got := readCached(t, c.FetcherWithoutReadAhead("liveFile", f.fetch), 0, 9)
	if !bytes.Equal(got, f.data) {
		t.Fatalf("read during initial scan = %q, want %q", got, f.data)
	}

	// Now let the background scan finish and verify budget trim runs.
	close(releaseScan)
	select {
	case <-scanDone:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not finish")
	}
	if !c.WaitIdle(3 * time.Second) {
		t.Fatal("cache did not become idle")
	}
	if size, _ := c.Stats(); size > 1500 {
		t.Fatalf("SyncUsage did not trim pre-existing cache to budget: %d > 1500", size)
	}
}

func TestBlockCacheSyncUsageRespectsContextCancel(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"a.blk", "b.blk"} {
		if err := os.WriteFile(filepath.Join(dir, name), make([]byte, 1000), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	c, err := OpenBlockCache(dir, 100, 1500)
	if err != nil {
		t.Fatal(err)
	}
	c.freeBytes = func(string) (uint64, error) { return blockCacheDiskReserve + 1<<20, nil }

	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{})
	c.dirSizeFn = func(walkCtx context.Context, d string, aborted func() bool) (int64, error) {
		close(started)
		<-walkCtx.Done()
		return 0, walkCtx.Err()
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		c.SyncUsage(ctx)
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not start")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not stop on context cancel")
	}

	// Still unsynced and untrimmed after cancel; a subsequent SyncUsage succeeds.
	if size, _ := c.Stats(); size != 2000 {
		t.Fatalf("canceled SyncUsage trimmed cache unexpectedly: %d", size)
	}
	c.dirSizeFn = dirSizeContext
	c.SyncUsage(context.Background())
	if size, _ := c.Stats(); size > 1500 {
		t.Fatalf("follow-up SyncUsage did not trim cache: %d", size)
	}
}

func TestBlockCacheSyncUsageAbortsOnClear(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "pre.blk"), make([]byte, 2000), 0o600); err != nil {
		t.Fatal(err)
	}

	c, err := OpenBlockCache(dir, 100, 5000)
	if err != nil {
		t.Fatal(err)
	}
	c.freeBytes = func(string) (uint64, error) { return blockCacheDiskReserve + 1<<20, nil }

	started := make(chan struct{})
	release := make(chan struct{})
	c.dirSizeFn = func(ctx context.Context, d string, aborted func() bool) (int64, error) {
		close(started)
		<-release
		if aborted() {
			return 0, errScanAborted
		}
		return 2000, nil
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		c.SyncUsage(context.Background())
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not start")
	}

	// Clear must not block on the in-flight walk.
	clearDone := make(chan struct{})
	go func() {
		defer close(clearDone)
		c.Clear()
	}()
	select {
	case <-clearDone:
	case <-time.After(3 * time.Second):
		t.Fatal("Clear blocked on SyncUsage walk")
	}

	close(release)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not finish after Clear")
	}

	c.mu.Lock()
	used := c.used
	synced := c.usedSynced
	c.mu.Unlock()
	if used != 0 || !synced {
		t.Fatalf("stale SyncUsage corrupted Clear state: used=%d synced=%v", used, synced)
	}
}

func TestBlockCacheSyncUsageReconcilesConcurrentWrites(t *testing.T) {
	dir := t.TempDir()
	for i, name := range []string{"old1.blk", "old2.blk"} {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, make([]byte, 1000), 0o600); err != nil {
			t.Fatal(err)
		}
		ts := time.Now().Add(-time.Duration(20-i) * time.Minute)
		_ = os.Chtimes(p, ts, ts)
	}

	c, err := OpenBlockCache(dir, 1000, 2500)
	if err != nil {
		t.Fatal(err)
	}
	c.freeBytes = func(string) (uint64, error) { return blockCacheDiskReserve + 1<<20, nil }

	started := make(chan struct{})
	release := make(chan struct{})
	c.dirSizeFn = func(ctx context.Context, d string, aborted func() bool) (int64, error) {
		// Snapshot disk before the concurrent write happens.
		n, err := dirSizeContext(ctx, d, aborted)
		close(started)
		<-release
		return n, err
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		c.SyncUsage(context.Background())
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not start")
	}

	// Persist a fresh block while SyncUsage is mid-walk (total on disk becomes 3000 > 2500).
	freshPath := filepath.Join(dir, "fresh.blk")
	c.persistBlockGeneration(freshPath, make([]byte, 1000), c.currentGeneration())
	if _, err := os.Stat(freshPath); err != nil {
		t.Fatalf("fresh block was not persisted during scan: %v", err)
	}

	close(release)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("SyncUsage did not finish")
	}

	if size, _ := c.Stats(); size > 2500 {
		t.Fatalf("budget exceeded after reconciling concurrent write: %d > 2500", size)
	}
	if _, err := os.Stat(freshPath); err != nil {
		t.Fatalf("newest block should survive eviction: %v", err)
	}
}
