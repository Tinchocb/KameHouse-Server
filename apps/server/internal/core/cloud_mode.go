package core

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/labstack/echo/v4"

	"kamehouse/internal/database/models"
)

// CloudMinPasswordLength es la longitud mínima de KAMEHOUSE_SERVER_PASSWORD en modo nube.
const CloudMinPasswordLength = 12

// CloudSettings es la configuración del modo nube (KAMEHOUSE_MODE=cloud). Con el modo
// apagado, todos los campos quedan en cero y el comportamiento no cambia.
type CloudSettings struct {
	Enabled        bool
	PublicURL      string // origen https normalizado, p. ej. https://kamehouse.duckdns.org
	TrustedProxies []*net.IPNet
}

// cloudModeRequested dice si el entorno pide el modo nube.
func cloudModeRequested() bool {
	return strings.EqualFold(strings.TrimSpace(os.Getenv("KAMEHOUSE_MODE")), "cloud")
}

// normalizePublicURL valida KAMEHOUSE_PUBLIC_URL: https con host, sin ruta, query,
// fragmento ni credenciales. Devuelve el origen normalizado.
func normalizePublicURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return "", errors.New("KAMEHOUSE_PUBLIC_URL debe ser una URL https válida, por ejemplo https://kamehouse.duckdns.org")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return "", errors.New("KAMEHOUSE_PUBLIC_URL no puede tener ruta, query, fragmento ni credenciales")
	}
	return "https://" + u.Host, nil
}

// parseTrustedProxies convierte KAMEHOUSE_TRUSTED_PROXIES (IPs o CIDR separados por comas)
// en redes. La lista no puede estar vacía en modo nube.
func parseTrustedProxies(raw string) ([]*net.IPNet, error) {
	var nets []*net.IPNet
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		if strings.Contains(p, "/") {
			_, n, err := net.ParseCIDR(p)
			if err != nil {
				return nil, fmt.Errorf("KAMEHOUSE_TRUSTED_PROXIES: %q no es un CIDR válido", p)
			}
			nets = append(nets, n)
			continue
		}
		ip := net.ParseIP(p)
		if ip == nil {
			return nil, fmt.Errorf("KAMEHOUSE_TRUSTED_PROXIES: %q no es una IP ni un CIDR", p)
		}
		if v4 := ip.To4(); v4 != nil {
			nets = append(nets, &net.IPNet{IP: v4, Mask: net.CIDRMask(32, 32)})
		} else {
			nets = append(nets, &net.IPNet{IP: ip, Mask: net.CIDRMask(128, 128)})
		}
	}
	if len(nets) == 0 {
		return nil, errors.New("KAMEHOUSE_TRUSTED_PROXIES es obligatoria en modo nube (IP o CIDR del proxy, por ejemplo 172.28.0.0/16)")
	}
	return nets, nil
}

// loadCloudSettings lee y valida el modo nube. Con el modo apagado devuelve valores vacíos
// y sin error.
func loadCloudSettings(cfg *Config) (CloudSettings, error) {
	if !cloudModeRequested() {
		return CloudSettings{}, nil
	}
	if len(cfg.Server.Password) < CloudMinPasswordLength {
		return CloudSettings{}, fmt.Errorf("modo nube: la contraseña del servidor (KAMEHOUSE_SERVER_PASSWORD) debe tener al menos %d caracteres", CloudMinPasswordLength)
	}
	if strings.TrimSpace(os.Getenv("KAMEHOUSE_SECRET_KEY")) == "" {
		return CloudSettings{}, errors.New("modo nube: KAMEHOUSE_SECRET_KEY es obligatoria para cifrar los secretos de Drive (genérala con: openssl rand -base64 32)")
	}
	if _, err := models.ParseSecretKey(os.Getenv("KAMEHOUSE_SECRET_KEY")); err != nil {
		return CloudSettings{}, fmt.Errorf("modo nube: %w", err)
	}
	dataDir := os.Getenv("KAMEHOUSE_DATA_DIR")
	if dataDir == "" || !filepath.IsAbs(dataDir) {
		return CloudSettings{}, errors.New("modo nube: KAMEHOUSE_DATA_DIR es obligatoria y debe ser una ruta absoluta")
	}
	publicURL, err := normalizePublicURL(os.Getenv("KAMEHOUSE_PUBLIC_URL"))
	if err != nil {
		return CloudSettings{}, fmt.Errorf("modo nube: %w", err)
	}
	proxies, err := parseTrustedProxies(os.Getenv("KAMEHOUSE_TRUSTED_PROXIES"))
	if err != nil {
		return CloudSettings{}, fmt.Errorf("modo nube: %w", err)
	}
	return CloudSettings{Enabled: true, PublicURL: publicURL, TrustedProxies: proxies}, nil
}

// cloudPublicOrigin devuelve el origen público para CORS y escrituras, o "" fuera del modo
// nube o si la variable no es válida (la validación de arranque ya lo rechaza).
func cloudPublicOrigin() string {
	if !cloudModeRequested() {
		return ""
	}
	origin, err := normalizePublicURL(os.Getenv("KAMEHOUSE_PUBLIC_URL"))
	if err != nil {
		return ""
	}
	return origin
}

// newClientIPExtractor decide de dónde sale la IP del cliente (c.RealIP()).
//
// Fuera del modo nube se mantiene la IP del socket. En modo nube, X-Forwarded-For solo
// se acepta si el socket es un proxy de confianza; loopback y redes privadas no son de
// confianza salvo que aparezcan en KAMEHOUSE_TRUSTED_PROXIES.
func newClientIPExtractor(cloud CloudSettings) echo.IPExtractor {
	if !cloud.Enabled {
		return echo.ExtractIPDirect()
	}
	opts := []echo.TrustOption{
		echo.TrustLoopback(false),
		echo.TrustLinkLocal(false),
		echo.TrustPrivateNet(false),
	}
	for _, n := range cloud.TrustedProxies {
		opts = append(opts, echo.TrustIPRange(n))
	}
	return echo.ExtractIPFromXFFHeader(opts...)
}

// shouldAutoDownloadFFmpeg indica si el arranque debe descargar FFmpeg/FFprobe en segundo
// plano cuando falta alguno de los binarios. En modo nube la imagen ya debe incluirlos y no
// se escribe software descargado en caliente dentro del contenedor.
func shouldAutoDownloadFFmpeg(cloud CloudSettings, ffmpegAvailable, ffprobeAvailable bool) bool {
	if ffmpegAvailable && ffprobeAvailable {
		return false
	}
	return !cloud.Enabled
}
