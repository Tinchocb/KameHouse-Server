package main

import (
	"slices"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"kamehouse/internal/core"
)

func TestCloudStartupConfigExcludesLocalhostAndLANOrigins(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("KAMEHOUSE_MODE", "cloud")
	t.Setenv("KAMEHOUSE_PUBLIC_URL", "https://kamehouse.duckdns.org")
	t.Setenv("KAMEHOUSE_TRUSTED_PROXIES", "172.28.0.0/16")
	t.Setenv("KAMEHOUSE_DATA_DIR", dataDir)
	t.Setenv("KAMEHOUSE_SECRET_KEY", strings.Repeat("A", 43)+"=")
	t.Setenv("KAMEHOUSE_HOST", "0.0.0.0")
	t.Setenv("KAMEHOUSE_ALLOW_LAN", "1")
	t.Setenv("KAMEHOUSE_ENV", "production")
	t.Setenv("KAMEHOUSE_CORS_ALLOWED_ORIGINS", "")
	t.Setenv("KAMEHOUSE_DEV_CORS_ORIGINS", "")

	nop := zerolog.Nop()
	cfg, _, err := core.NewConfig(&core.ConfigOptions{
		Flags: core.KameHouseFlags{DataDir: dataDir, Host: "0.0.0.0", Port: 43211, Password: "clave-larga-nube-123"},
	}, &nop)
	if err != nil {
		t.Fatalf("NewConfig falló en modo nube: %v", err)
	}

	got := appendListenCorsOrigins(
		slices.Clone(cfg.Server.CorsOrigins),
		true,
		"0.0.0.0",
		43211,
		allowLANFromEnv(),
		func() []string { return []string{"10.0.0.15", "172.28.0.3"} },
	)

	if !slices.Contains(got, "https://kamehouse.duckdns.org") {
		t.Fatalf("falta KAMEHOUSE_PUBLIC_URL en CORS de arranque en nube: %v", got)
	}
	for _, o := range got {
		if strings.Contains(o, "localhost:43211") || strings.Contains(o, "127.0.0.1") || strings.Contains(o, "0.0.0.0") || strings.Contains(o, "10.0.0.15") || strings.Contains(o, "172.28.0.3") {
			t.Fatalf("CORS de arranque en nube contaminado con origen local/LAN %q: %v", o, got)
		}
		if core.IsOpaqueOrigin(o) {
			t.Fatalf("CORS de arranque en nube no debe contener origen opaco %q: %v", o, got)
		}
	}
}

func TestAppendListenCorsOriginsSkipsAllLocalAndLANInCloudMode(t *testing.T) {
	t.Setenv("KAMEHOUSE_MODE", "cloud")
	t.Setenv("KAMEHOUSE_HOST", "0.0.0.0")
	t.Setenv("KAMEHOUSE_ALLOW_LAN", "1")

	base := []string{"https://kamehouse.duckdns.org", "tauri://localhost"}
	got := appendListenCorsOrigins(
		slices.Clone(base),
		true,
		"0.0.0.0",
		43211,
		allowLANFromEnv(),
		func() []string { return []string{"10.0.0.15", "172.28.0.3"} },
	)

	if !slices.Equal(got, base) {
		t.Fatalf("en modo nube no deben añadirse orígenes de escucha ni LAN: got=%v want=%v", got, base)
	}
	for _, o := range got {
		if strings.HasPrefix(o, "http://") {
			t.Fatalf("apareció un origen http local/LAN en modo nube: %q", o)
		}
	}
}

func TestAppendListenCorsOriginsAddsLocalAndLANOutsideCloudMode(t *testing.T) {
	t.Setenv("KAMEHOUSE_ALLOW_LAN", "1")

	got := appendListenCorsOrigins(
		[]string{"http://localhost:5173"},
		false,
		"0.0.0.0",
		43211,
		allowLANFromEnv(),
		func() []string { return []string{"192.168.1.50"} },
	)

	for _, expected := range []string{
		"http://localhost:5173",
		"http://0.0.0.0:43211",
		"http://localhost:43211",
		"http://127.0.0.1:43211",
		"http://192.168.1.50:43211",
	} {
		if !slices.Contains(got, expected) {
			t.Fatalf("modo local debe conservar/añadir %q, got=%v", expected, got)
		}
	}
}
