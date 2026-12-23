package ffmpegutil

import (
	"context"
	"os"
	"sync/atomic"
	"testing"

	"github.com/rs/zerolog"
)

// Tras un reinicio, las versiones se leen del archivo guardado y no se lanza ningún proceso. Si un
// binario cambia de tamaño, su versión guardada deja de valer y solo ese binario vuelve a consultarse.
func TestGetStatusReusesPersistedVersionsAcrossRestarts(t *testing.T) {
	cacheDir := t.TempDir()
	ffmpegPath := fakeBinary(t, cacheDir, "ffmpeg.exe")
	ffprobePath := fakeBinary(t, cacheDir, "ffprobe.exe")

	var runs atomic.Int32
	prev := versionCommand
	versionCommand = func(ctx context.Context, bin string) ([]byte, error) {
		runs.Add(1)
		return []byte("ffmpeg version test\n"), nil
	}
	t.Cleanup(func() { versionCommand = prev })

	logger := zerolog.Nop()
	m := NewManager(cacheDir, &logger)
	if st := m.GetStatus(ffmpegPath, ffprobePath); !st.FFmpegAvailable || !st.FFprobeAvailable {
		t.Fatalf("primer arranque: estado inesperado %+v", st)
	}
	if n := runs.Load(); n != 2 {
		t.Fatalf("primer arranque lanzó %d procesos; se esperaban 2", n)
	}

	// Reinicio simulado: se pierden la caché en memoria y el almacén abierto; el archivo sobrevive.
	simulateRestart(cacheDir)
	runs.Store(0)
	if st := m.GetStatus(ffmpegPath, ffprobePath); !st.FFmpegAvailable || !st.FFprobeAvailable {
		t.Fatalf("tras reiniciar: estado inesperado %+v", st)
	}
	if n := runs.Load(); n != 0 {
		t.Fatalf("tras reiniciar se lanzaron %d procesos; se esperaba 0", n)
	}

	// Si ffmpeg cambia de tamaño, solo ffmpeg vuelve a consultarse.
	if err := os.WriteFile(ffmpegPath, []byte("otro contenido, otro tamaño"), 0o755); err != nil {
		t.Fatal(err)
	}
	simulateRestart(cacheDir)
	runs.Store(0)
	m.GetStatus(ffmpegPath, ffprobePath)
	if n := runs.Load(); n != 1 {
		t.Fatalf("con ffmpeg cambiado se lanzaron %d procesos; se esperaba 1 (solo ffmpeg)", n)
	}
}

// simulateRestart borra la caché en memoria y el almacén abierto, como si el proceso arrancara de nuevo.
func simulateRestart(cacheDir string) {
	versionCache.Range(func(key, _ any) bool {
		versionCache.Delete(key)
		return true
	})
	versionStores.Delete(cacheDir)
}
