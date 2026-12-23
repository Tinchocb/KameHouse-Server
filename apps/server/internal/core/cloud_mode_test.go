package core

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const cloudTestPassword = "clave-larga-123"

// setCloudEnv limpia las variables que influyen en el modo nube y aplica las indicadas.
func setCloudEnv(t *testing.T, env map[string]string) {
	t.Helper()
	for _, k := range []string{
		"KAMEHOUSE_MODE", "KAMEHOUSE_PUBLIC_URL", "KAMEHOUSE_TRUSTED_PROXIES", "KAMEHOUSE_DATA_DIR",
		"KAMEHOUSE_ENV", "KAMEHOUSE_CORS_ALLOWED_ORIGINS", "KAMEHOUSE_DEV_CORS_ORIGINS", "KAMEHOUSE_ALLOW_LAN", "KAMEHOUSE_SECRET_KEY",
	} {
		t.Setenv(k, "")
	}
	for k, v := range env {
		t.Setenv(k, v)
	}
}

// validCloudEnv devuelve un entorno de nube válido con una carpeta de datos temporal.
func validCloudEnv(t *testing.T) map[string]string {
	t.Helper()
	return map[string]string{
		"KAMEHOUSE_MODE":            "cloud",
		"KAMEHOUSE_PUBLIC_URL":      "https://kamehouse.duckdns.org",
		"KAMEHOUSE_TRUSTED_PROXIES": "172.28.0.0/16",
		"KAMEHOUSE_DATA_DIR":        t.TempDir(),
		"KAMEHOUSE_SECRET_KEY":      cloudTestSecretKey(),
	}
}

// cloudTestSecretKey es una KAMEHOUSE_SECRET_KEY válida: 32 bytes (todos cero) en base64.
func cloudTestSecretKey() string { return strings.Repeat("A", 43) + "=" }

func cloudTestConfig(password string) *Config {
	cfg := &Config{}
	cfg.Server.Password = password
	return cfg
}

func TestCloudModeOffByDefault(t *testing.T) {
	setCloudEnv(t, nil)
	s, err := loadCloudSettings(cloudTestConfig(cloudTestPassword))
	if err != nil || s.Enabled || s.PublicURL != "" || len(s.TrustedProxies) != 0 {
		t.Fatalf("sin KAMEHOUSE_MODE el modo nube debe quedar apagado: %+v, err=%v", s, err)
	}
}

func TestCloudModeRequiresSecretKey(t *testing.T) {
	env := validCloudEnv(t)
	delete(env, "KAMEHOUSE_SECRET_KEY")
	setCloudEnv(t, env)
	if _, err := loadCloudSettings(cloudTestConfig(cloudTestPassword)); err == nil || !strings.Contains(err.Error(), "KAMEHOUSE_SECRET_KEY") {
		t.Fatalf("modo nube sin KAMEHOUSE_SECRET_KEY debe rechazarse, err=%v", err)
	}
	env["KAMEHOUSE_SECRET_KEY"] = "no-es-base64"
	setCloudEnv(t, env)
	if _, err := loadCloudSettings(cloudTestConfig(cloudTestPassword)); err == nil {
		t.Fatal("una KAMEHOUSE_SECRET_KEY inválida debe rechazarse en modo nube")
	}
}

func TestCloudModeValidConfig(t *testing.T) {
	setCloudEnv(t, validCloudEnv(t))
	s, err := loadCloudSettings(cloudTestConfig(cloudTestPassword))
	if err != nil {
		t.Fatalf("configuración válida rechazada: %v", err)
	}
	if !s.Enabled || s.PublicURL != "https://kamehouse.duckdns.org" || len(s.TrustedProxies) != 1 {
		t.Fatalf("configuración inesperada: %+v", s)
	}
	if !s.TrustedProxies[0].Contains(net.ParseIP("172.28.5.1")) {
		t.Fatalf("la red de proxies no contiene 172.28.5.1: %v", s.TrustedProxies[0])
	}
}

func TestCloudModeRejectsInvalidConfig(t *testing.T) {
	cases := []struct {
		name     string
		override map[string]string
		password string
		wantErr  string
	}{
		{"contraseña corta", nil, "corta", "12 caracteres"},
		{"sin KAMEHOUSE_DATA_DIR", map[string]string{"KAMEHOUSE_DATA_DIR": ""}, "", "KAMEHOUSE_DATA_DIR"},
		{"KAMEHOUSE_DATA_DIR relativa", map[string]string{"KAMEHOUSE_DATA_DIR": "data"}, "", "KAMEHOUSE_DATA_DIR"},
		{"URL pública sin https", map[string]string{"KAMEHOUSE_PUBLIC_URL": "http://kamehouse.duckdns.org"}, "", "https"},
		{"URL pública con ruta", map[string]string{"KAMEHOUSE_PUBLIC_URL": "https://kamehouse.duckdns.org/app"}, "", "ruta"},
		{"sin proxies de confianza", map[string]string{"KAMEHOUSE_TRUSTED_PROXIES": ""}, "", "obligatoria"},
		{"CIDR inválido", map[string]string{"KAMEHOUSE_TRUSTED_PROXIES": "172.28.0.0/99"}, "", "CIDR"},
		{"IP inválida", map[string]string{"KAMEHOUSE_TRUSTED_PROXIES": "proxy-local"}, "", "IP ni un CIDR"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := validCloudEnv(t)
			for k, v := range tc.override {
				env[k] = v
			}
			setCloudEnv(t, env)
			password := cloudTestPassword
			if tc.password != "" {
				password = tc.password
			}
			_, err := loadCloudSettings(cloudTestConfig(password))
			if err == nil {
				t.Fatal("la configuración inválida debió rechazarse")
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("el mensaje %q no menciona %q", err.Error(), tc.wantErr)
			}
		})
	}
}

// En modo nube X-Forwarded-For solo se acepta desde un proxy de confianza; fuera de la nube
// la IP siempre es la del socket.
func TestCloudClientIPOnlyFromTrustedProxies(t *testing.T) {
	_, proxyNet, err := net.ParseCIDR("172.28.0.0/16")
	if err != nil {
		t.Fatal(err)
	}
	cloud := newClientIPExtractor(CloudSettings{Enabled: true, TrustedProxies: []*net.IPNet{proxyNet}})

	cases := []struct {
		name   string
		remote string
		xff    string
		want   string
	}{
		{"proxy de confianza: el cliente real sale de X-Forwarded-For", "172.28.0.2:40000", "203.0.113.9", "203.0.113.9"},
		{"cadena: se toma el primer salto no confiable por la derecha", "172.28.0.2:40000", "198.51.100.1, 203.0.113.9", "203.0.113.9"},
		{"socket no confiable: la cabecera se ignora", "198.51.100.7:50000", "10.0.0.1", "198.51.100.7"},
		{"loopback no es de confianza si no está en la lista", "127.0.0.1:50000", "203.0.113.9", "127.0.0.1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = tc.remote
			if tc.xff != "" {
				req.Header.Set("X-Forwarded-For", tc.xff)
			}
			if got := cloud(req); got != tc.want {
				t.Fatalf("IP del cliente = %q, se esperaba %q", got, tc.want)
			}
		})
	}
}

func TestLocalModeIgnoresForwardedFor(t *testing.T) {
	extract := newClientIPExtractor(CloudSettings{})
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "203.0.113.1:50000"
	req.Header.Set("X-Forwarded-For", "198.51.100.1")
	if got := extract(req); got != "203.0.113.1" {
		t.Fatalf("modo local debe usar la IP del socket, obtuve %q", got)
	}
}

// En modo nube el origen público es el único origen web propio: no quedan orígenes de
// desarrollo ni de localhost.
func TestCloudCorsOriginsKeepOnlyPublicOrigin(t *testing.T) {
	setCloudEnv(t, validCloudEnv(t))
	cfg := cloudTestConfig(cloudTestPassword)
	resolveCorsOrigins(cfg)

	if !containsString(cfg.Server.CorsOrigins, "https://kamehouse.duckdns.org") {
		t.Fatalf("falta el origen público en CORS: %v", cfg.Server.CorsOrigins)
	}
	for _, dev := range []string{"http://localhost:5173", "http://localhost:3000", "http://localhost:43210", "http://127.0.0.1:5173"} {
		if containsString(cfg.Server.CorsOrigins, dev) {
			t.Fatalf("el modo nube no debe incluir el origen de desarrollo %q", dev)
		}
	}
}

func TestCloudCorsOriginsIgnoreAllowLANAndServerPort(t *testing.T) {
	env := validCloudEnv(t)
	env["KAMEHOUSE_ALLOW_LAN"] = "1"
	setCloudEnv(t, env)

	cfg := cloudTestConfig(cloudTestPassword)
	cfg.Server.Host = "0.0.0.0"
	cfg.Server.Port = 43211
	resolveCorsOrigins(cfg)

	if !containsString(cfg.Server.CorsOrigins, "https://kamehouse.duckdns.org") {
		t.Fatalf("falta el origen público en CORS: %v", cfg.Server.CorsOrigins)
	}
	for _, o := range cfg.Server.CorsOrigins {
		if strings.HasPrefix(o, "http://") && o != "http://tauri.localhost" {
			t.Fatalf("el modo nube no debe incluir orígenes http locales ni LAN, apareció %q en %v", o, cfg.Server.CorsOrigins)
		}
		if IsOpaqueOrigin(o) {
			t.Fatalf("el modo nube no debe incluir orígenes opacos (%q) aunque haya contraseña: %v", o, cfg.Server.CorsOrigins)
		}
	}
}

func TestCloudDisablesFFmpegAutoDownload(t *testing.T) {
	if shouldAutoDownloadFFmpeg(CloudSettings{Enabled: true}, false, false) {
		t.Fatal("el modo nube no debe auto-descargar FFmpeg aunque falten los binarios")
	}
	if !shouldAutoDownloadFFmpeg(CloudSettings{Enabled: false}, false, true) {
		t.Fatal("fuera del modo nube sí debe auto-descargar cuando falta ffmpeg")
	}
	if shouldAutoDownloadFFmpeg(CloudSettings{Enabled: false}, true, true) {
		t.Fatal("no debe auto-descargar cuando ambos binarios ya están presentes")
	}
}
