package handlers

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Las consultas cercanas de estadisticas de cache comparten un unico recorrido del disco: la
// pantalla de Sistema consulta cada 1,5 s durante el calentamiento.
func TestCachedCacheDiskStatsSharesOneWalkWithinTTL(t *testing.T) {
	invalidateCacheDiskStats()
	var walks atomic.Int32
	measure := func() cacheDiskStats {
		walks.Add(1)
		return cacheDiskStats{videofiles: 42}
	}

	for range 5 {
		if got := cachedCacheDiskStats("/cache", measure).videofiles; got != 42 {
			t.Fatalf("videofiles = %d, se esperaba 42", got)
		}
	}
	if n := walks.Load(); n != 1 {
		t.Fatalf("recorridos = %d, se esperaba 1 para consultas dentro del TTL", n)
	}

	invalidateCacheDiskStats()
	cachedCacheDiskStats("/cache", measure)
	if n := walks.Load(); n != 2 {
		t.Fatalf("tras invalidar: recorridos = %d, se esperaba 2", n)
	}

	cachedCacheDiskStats("/otra-cache", measure)
	if n := walks.Load(); n != 3 {
		t.Fatalf("otro directorio de cache reutilizo la medida: recorridos = %d, se esperaba 3", n)
	}
}

// Consultas simultaneas esperan al mismo recorrido en vez de lanzar uno cada una.
func TestCachedCacheDiskStatsCollapsesConcurrentCallers(t *testing.T) {
	invalidateCacheDiskStats()
	var walks atomic.Int32
	measure := func() cacheDiskStats {
		walks.Add(1)
		time.Sleep(50 * time.Millisecond)
		return cacheDiskStats{videofiles: 7}
	}

	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if got := cachedCacheDiskStats("/cache", measure).videofiles; got != 7 {
				t.Errorf("videofiles = %d, se esperaba 7", got)
			}
		}()
	}
	close(start)
	wg.Wait()

	if n := walks.Load(); n != 1 {
		t.Fatalf("recorridos concurrentes = %d, se esperaba 1", n)
	}
}

// Una medida que empezo antes de invalidar no puede publicarse despues: volveria a mostrar tamanos
// anteriores a la limpieza durante el TTL.
func TestInvalidatedMeasurementIsNotPublished(t *testing.T) {
	invalidateCacheDiskStats()
	release := make(chan struct{})
	started := make(chan struct{})
	go func() {
		cachedCacheDiskStats("/cache", func() cacheDiskStats {
			close(started)
			<-release
			return cacheDiskStats{videofiles: 1}
		})
	}()
	<-started
	invalidateCacheDiskStats()
	close(release)

	// Esperar a que la medida anterior termine antes de comprobar lo que quedo publicado.
	time.Sleep(20 * time.Millisecond)

	var walks atomic.Int32
	fresh := cachedCacheDiskStats("/cache", func() cacheDiskStats {
		walks.Add(1)
		return cacheDiskStats{videofiles: 2}
	})
	if fresh.videofiles != 2 || walks.Load() != 1 {
		t.Fatalf("la medida anterior a la invalidacion se publico: videofiles=%d, recorridos=%d", fresh.videofiles, walks.Load())
	}
}
