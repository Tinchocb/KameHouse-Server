package ffmpegutil

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// fakeBinary crea un archivo dentro de <cacheDir>/bin: la resolución de rutas solo acepta binarios ahí
// o en el PATH. Los tests inyectan la consulta de versión, así que el contenido no importa.
func fakeBinary(t *testing.T, cacheDir, name string) string {
	t.Helper()
	dir := filepath.Join(cacheDir, "bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

// Una consulta de estado con binarios lentos no debe retener el lock del gestor, y ffmpeg y ffprobe
// deben consultarse a la vez.
func TestManagerGetStatusProbesInParallelWithoutLock(t *testing.T) {
	cacheDir := t.TempDir()
	ffmpegPath := fakeBinary(t, cacheDir, "ffmpeg.exe")
	ffprobePath := fakeBinary(t, cacheDir, "ffprobe.exe")

	release := make(chan struct{})
	started := make(chan string, 4)
	prev := versionCommand
	versionCommand = func(ctx context.Context, bin string) ([]byte, error) {
		started <- bin
		<-release
		return []byte("ffmpeg version test\n"), nil
	}
	t.Cleanup(func() { versionCommand = prev })

	logger := zerolog.Nop()
	m := NewManager(cacheDir, &logger)
	done := make(chan FFmpegStatus, 1)
	go func() { done <- m.GetStatus(ffmpegPath, ffprobePath) }()

	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatal("ffmpeg y ffprobe no se consultaron en paralelo")
		}
	}
	if !m.mu.TryLock() {
		close(release)
		t.Fatal("GetStatus retiene el lock del gestor mientras consulta los binarios")
	}
	m.mu.Unlock()
	close(release)

	select {
	case st := <-done:
		if !st.FFmpegAvailable || !st.FFprobeAvailable {
			t.Fatalf("estado inesperado: %+v", st)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("GetStatus no terminó")
	}
}

// Consultas concurrentes en frío del mismo binario comparten un solo proceso `-version`.
func TestGetBinaryVersionDedupesConcurrentColdLookups(t *testing.T) {
	bin := fakeBinary(t, t.TempDir(), "ffmpeg.exe")
	var runs atomic.Int32
	prev := versionCommand
	versionCommand = func(ctx context.Context, path string) ([]byte, error) {
		runs.Add(1)
		time.Sleep(100 * time.Millisecond)
		return []byte("ffmpeg version test\n"), nil
	}
	t.Cleanup(func() { versionCommand = prev })

	const callers = 8
	results := make(chan string, callers)
	for i := 0; i < callers; i++ {
		go func() { results <- GetBinaryVersion(bin) }()
	}
	for i := 0; i < callers; i++ {
		if v := <-results; v != "ffmpeg version test" {
			t.Fatalf("versión = %q", v)
		}
	}
	if n := runs.Load(); n != 1 {
		t.Fatalf("%d consultas concurrentes lanzaron %d procesos; se esperaba 1", callers, n)
	}
}
