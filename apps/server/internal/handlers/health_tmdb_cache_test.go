package handlers

import (
	"context"
	"testing"
	"time"
)

// Con un resultado vigente en caché, checkTMDBCached no vuelve a consultar TMDB. Aquí el cliente es nil:
// si consultara, checkTMDB devolvería "degraded".
func TestCheckTMDBCachedReusesFreshResult(t *testing.T) {
	t.Cleanup(func() { tmdbReachCache.Store(nil) })
	tmdbReachCache.Store(&tmdbReachEntry{
		result:    HealthCheckResult{Status: "ok", Message: "TMDB reachable"},
		expiresAt: time.Now().Add(time.Minute),
	})
	got := checkTMDBCached(context.Background(), nil)
	if got.Status != "ok" || got.Message != "TMDB reachable" {
		t.Fatalf("se esperaba el resultado en caché, llegó %+v", got)
	}
}

// Vencido el TTL, el chequeo vuelve a correr: con cliente nil el resultado nuevo es "degraded".
func TestCheckTMDBCachedRechecksExpiredResult(t *testing.T) {
	t.Cleanup(func() { tmdbReachCache.Store(nil) })
	tmdbReachCache.Store(&tmdbReachEntry{
		result:    HealthCheckResult{Status: "ok"},
		expiresAt: time.Now().Add(-time.Second),
	})
	got := checkTMDBCached(context.Background(), nil)
	if got.Status != "degraded" {
		t.Fatalf("con el TTL vencido se esperaba una consulta nueva (degraded), llegó %+v", got)
	}
}
