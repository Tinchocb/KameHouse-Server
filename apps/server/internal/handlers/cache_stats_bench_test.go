package handlers

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// Coste de una medida de disco sobre una carpeta de miniaturas grande. Cada sondeo de la
// pantalla de Sistema pagaba este recorrido entero; ahora lo comparten las consultas cercanas.
func BenchmarkCalcDirStats5000Files(b *testing.B) {
	dir := b.TempDir()
	for i := range 5000 {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("thumb-%05d.jpg", i)), []byte("x"), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	b.ResetTimer()
	for b.Loop() {
		calcDirStats(dir)
	}
}

// Una consulta dentro del TTL no recorre el disco: solo lee la medida compartida.
func BenchmarkCachedCacheDiskStatsHit(b *testing.B) {
	invalidateCacheDiskStats()
	measure := func() cacheDiskStats { return cacheDiskStats{videofiles: 1} }
	cachedCacheDiskStats("/cache", measure)
	b.ResetTimer()
	for b.Loop() {
		cachedCacheDiskStats("/cache", measure)
	}
}
