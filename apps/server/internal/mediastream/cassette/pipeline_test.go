package cassette

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kamehouse/internal/mediastream/videofile"

	"github.com/rs/zerolog"
)

func TestPipeline_Initialization(t *testing.T) {
	logger := zerolog.New(os.Stderr)
	keyframes := &KeyframeIndex{Keyframes: []float64{0, 2, 4, 6, 8, 10}, IsDone: true}

	tempDir := t.TempDir()
	sessionOut := filepath.Join(tempDir, "session-init")
	streamDir := filepath.Join(tempDir, "stream-init")
	_ = os.MkdirAll(sessionOut, 0755)
	_ = os.MkdirAll(streamDir, 0755)

	session := &Session{
		Path:      "test.mp4",
		Out:       sessionOut,
		Keyframes: keyframes,
		Info: &videofile.MediaInfo{
			Duration: 10,
			Video: &videofile.Video{
				Codec:  "h264",
				Width:  1920,
				Height: 1080,
			},
		},
	}
	settings := &Settings{
		StreamDir: streamDir,
	}
	gov := NewGovernor(2, false, &logger)

	cfg := PipelineConfig{
		Kind:     VideoKind,
		Label:    "video (1080p)",
		Session:  session,
		Settings: settings,
		Governor: gov,
		Logger:   &logger,
		BuildArgs: func(segmentTimes string, hw *HwAccelProfile) []string {
			return []string{"-c:v", "libx264"}
		},
		OutPathFmt: func(encoderID int) string {
			return filepath.Join(sessionOut, "segment-%d.ts")
		},
	}

	p := NewPipeline(cfg)
	if p == nil {
		t.Fatal("expected pipeline to be created")
	}
	defer p.Kill()

	if p.kind != VideoKind {
		t.Errorf("expected kind to be VideoKind, got %v", p.kind)
	}
}

func TestPipeline_GetSegment_Concurrent_ThreadSafety(t *testing.T) {
	logger := zerolog.New(os.Stderr)
	keyframes := &KeyframeIndex{Keyframes: []float64{0, 2, 4, 6, 8, 10}, IsDone: true}

	tempDir := t.TempDir()
	sessionOut := filepath.Join(tempDir, "session-concurrent")
	streamDir := filepath.Join(tempDir, "stream-concurrent")
	_ = os.MkdirAll(sessionOut, 0755)
	_ = os.MkdirAll(streamDir, 0755)

	session := &Session{
		Path:      "test.mp4",
		Out:       sessionOut,
		Keyframes: keyframes,
		Info: &videofile.MediaInfo{
			Duration: 10,
			Video: &videofile.Video{
				Codec:  "h264",
				Width:  1920,
				Height: 1080,
			},
		},
	}
	settings := &Settings{
		StreamDir: streamDir,
	}
	gov := NewGovernor(4, false, &logger)

	cfg := PipelineConfig{
		Kind:     VideoKind,
		Label:    "video (1080p)",
		Session:  session,
		Settings: settings,
		Governor: gov,
		Logger:   &logger,
		BuildArgs: func(segmentTimes string, hw *HwAccelProfile) []string {
			return []string{"-c:v", "libx264"}
		},
		OutPathFmt: func(encoderID int) string {
			return filepath.Join(sessionOut, "segment-%d-%d.ts")
		},
	}

	p := NewPipeline(cfg)
	defer p.Kill()

	// Mark segment 0 as ready so WaitFor returns immediately without spawning process/waiting
	p.segments.MarkReady(0, 0)

	want := p.segmentPath(0)
	paths := make([]string, 20)
	errs := make([]error, 20)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			paths[i], errs[i] = p.GetSegment(ctx, 0)
		}(i)
	}
	wg.Wait()

	for i := range paths {
		if errs[i] != nil {
			t.Errorf("GetSegment #%d: %v", i, errs[i])
		} else if paths[i] != want {
			t.Errorf("GetSegment #%d = %q, want %q", i, paths[i], want)
		}
	}
}

func TestPipeline_Heads_SlotReuse(t *testing.T) {
	logger := zerolog.New(os.Stderr)
	keyframes := &KeyframeIndex{Keyframes: []float64{0, 2, 4, 6, 8, 10}, IsDone: true}

	tempDir := t.TempDir()
	sessionOut := filepath.Join(tempDir, "session-heads")
	streamDir := filepath.Join(tempDir, "stream-heads")
	_ = os.MkdirAll(sessionOut, 0755)
	_ = os.MkdirAll(streamDir, 0755)

	session := &Session{
		Path:      "test.mp4",
		Out:       sessionOut,
		Keyframes: keyframes,
		Info: &videofile.MediaInfo{
			Duration: 10,
			Video: &videofile.Video{
				Codec:  "h264",
				Width:  1920,
				Height: 1080,
			},
		},
	}
	settings := &Settings{
		StreamDir: streamDir,
	}
	gov := NewGovernor(4, false, &logger)

	cfg := PipelineConfig{
		Kind:     VideoKind,
		Label:    "video (1080p)",
		Session:  session,
		Settings: settings,
		Governor: gov,
		Logger:   &logger,
		BuildArgs: func(segmentTimes string, hw *HwAccelProfile) []string {
			return []string{"-c:v", "libx264"}
		},
		OutPathFmt: func(encoderID int) string {
			return filepath.Join(sessionOut, "segment-%d-%d.ts")
		},
	}

	p := NewPipeline(cfg)
	defer p.Kill()

	// Simulate adding two heads
	_, cancel1 := context.WithCancel(context.Background())
	_, cancel2 := context.WithCancel(context.Background())

	p.headsMu.Lock()
	p.heads = append(p.heads, head{segment: 0, end: 5, cancel: cancel1})
	p.heads = append(p.heads, head{segment: 5, end: 10, cancel: cancel2})
	p.headsMu.Unlock()

	if len(p.heads) != 2 {
		t.Fatalf("expected 2 heads, got %d", len(p.heads))
	}

	// Mark both as deleted
	p.headsMu.Lock()
	p.heads[0] = deletedHead
	p.heads[1] = deletedHead
	p.headsMu.Unlock()

	// Run a new head: should reuse slot 0
	newHeadCancel := func() {}
	p.headsMu.Lock()
	encoderID := -1
	for i, h := range p.heads {
		if h.segment == -1 && h.end == -1 {
			encoderID = i
			p.heads[i] = head{segment: 10, end: 15, cancel: newHeadCancel}
			break
		}
	}
	p.headsMu.Unlock()

	if encoderID != 0 {
		t.Errorf("expected new head to reuse slot 0, got slot %d", encoderID)
	}

	if len(p.heads) != 2 {
		t.Errorf("expected heads array length to remain 2, got %d", len(p.heads))
	}
}

func TestComputeHeadEnd_MatchesVariantPlaylist(t *testing.T) {
	ki := &KeyframeIndex{Keyframes: []float64{0, 4, 8}, IsDone: false}
	playlist := GenerateVariantPlaylist(ki, 12, "")

	if !strings.Contains(playlist, "segment-0.ts") || !strings.Contains(playlist, "segment-1.ts") {
		t.Fatalf("playlist debería anunciar segment-0.ts y segment-1.ts, got:\n%s", playlist)
	}
	if strings.Contains(playlist, "segment-2.ts") {
		t.Fatalf("playlist no debería anunciar segment-2.ts mientras !IsDone, got:\n%s", playlist)
	}

	// Cada segmento anunciado en la playlist debe poder lanzar un head (start < end).
	for _, seg := range []int32{0, 1} {
		end := computeHeadEnd(seg, 3, false)
		if seg >= end {
			t.Fatalf("start=%d con length=3 (!isDone): computeHeadEnd devolvió %d (start >= end bloquearía GetSegment)", seg, end)
		}
		if end != 2 {
			t.Fatalf("start=%d con length=3 (!isDone): got end=%d, want 2", seg, end)
		}
	}

	if got := computeHeadEnd(2, 3, true); got != 3 {
		t.Fatalf("start=2 con length=3 (isDone): got end=%d, want 3", got)
	}
}
