package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"kamehouse/internal/core"
	"kamehouse/internal/handlers"
	"kamehouse/internal/util"

	"github.com/rs/zerolog"
)

//go:embed all:web
var WebFS embed.FS

//go:embed internal/icon/logo.png
var embeddedLogo []byte

func main() {
	// Global context canceled on OS signals (SIGINT, SIGTERM)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Printf("ERROR: server application failed: %v", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	util.LoadDotEnvFile()

	// Parse CLI flags
	flags := core.GetKameHouseFlags()

	portStr := os.Getenv("KAMEHOUSE_PORT")
	portStrVal := 43211
	if flags.Port != 0 {
		portStrVal = flags.Port
	} else if portStr != "" {
		if p, err := strconv.Atoi(portStr); err == nil {
			portStrVal = p
		}
	}
	hostStr := os.Getenv("KAMEHOUSE_HOST")
	if flags.Host != "" {
		hostStr = flags.Host
	} else if hostStr == "" {
		hostStr = "127.0.0.1"
	}

	// Initialize robust arguments required by NewKameHouse inside KameHouse.
	configOpts := &core.ConfigOptions{
		Flags:        flags,
		EmbeddedLogo: embeddedLogo,
	}

	app := core.NewKameHouse(configOpts)
	// Every exit after initialization (including bind/TLS/Serve failures) owns cleanup.
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		app.Cleanup(cleanupCtx)
	}()

	e := core.NewEchoApp(app, &WebFS)
	if app.Cloud.Enabled {
		app.Logger.Info().Str("publicURL", app.Cloud.PublicURL).Msg("server: modo nube activo (sin exenciones de loopback, puerto fijo)")
	}

	if app.Flags.IsDesktopSidecar {
		app.WSEventManager.ExitIfNoConnsAsDesktopSidecar()
	}

	bindListener, bindHost, bindPort, err := resolveBindableAddress(hostStr, portStrVal, app.Flags.IsDesktopSidecar || app.Cloud.Enabled, app.Logger)
	if err != nil {
		return err
	}
	defer bindListener.Close()

	// Keep config/flags aligned with the real listen address so GetServerURI, CORS, and
	// "open browser on start" use the same port (important when we fall back to ephemeral).
	app.Config.Server.Host = bindHost
	app.Config.Server.Port = bindPort
	app.Flags.Host = bindHost
	app.Flags.Port = bindPort
	fmt.Printf("[KAMEHOUSE_PORT_HANDSHAKE: %d]\n", bindPort)
	if bindPort != portStrVal {
		app.Logger.Warn().
			Int("requestedPort", portStrVal).
			Int("listeningPort", bindPort).
			Str("host", bindHost).
			Msg("server: configured HTTP port unavailable; listening on alternate port")
	}

	// Add the actual listening address as an allowed origin so that direct-browser
	// access (without the frontend dev proxy) doesn't get blocked by WebSocket
	// CheckOrigin or HTTP CORS. In cloud mode only KAMEHOUSE_PUBLIC_URL is allowed.
	app.Config.Server.CorsOrigins = appendListenCorsOrigins(
		app.Config.Server.CorsOrigins,
		app.Cloud.Enabled,
		bindHost,
		bindPort,
		allowLANFromEnv(),
		util.GetLocalIPv4Addresses,
	)

	// Initialize routes AFTER CORS origins have been resolved and finalized!
	handlers.InitRoutes(app, e)
	addr := fmt.Sprintf("%s:%d", bindHost, bindPort)
	srv := &http.Server{
		Addr:              addr,
		Handler:           e,
		ReadHeaderTimeout: 10 * time.Second,  // limits slow header sends (Slowloris)
		ReadTimeout:       30 * time.Second,  // full request body read limit
		WriteTimeout:      0,                 // 0 = no limit (required for long HLS/segmented responses); mitigated by ReadHeaderTimeout + IdleTimeout. When behind a reverse proxy (nginx/Caddy), set proxy_write_timeout there to bound it.
		IdleTimeout:       120 * time.Second, // keep-alive max lifetime
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		shutdownHTTPServer(shutdownCtx, srv, app.Logger)
	}()

	// Start server concurrently
	errCh := make(chan error, 1)
	go func() {
		app.Logger.Info().Msg(fmt.Sprintf("server listening on %s", addr))
		if app.Config.Server.TLS.Enabled {
			if err := core.GenerateSelfSignedCert(app.Config.Server.TLS.CertPath, app.Config.Server.TLS.KeyPath, app.Logger); err != nil {
				app.Logger.Error().Err(err).Msg("failed to generate/verify TLS certificate")
				errCh <- err
				return
			}
			if daysLeft, certErr := core.CertDaysLeft(app.Config.Server.TLS.CertPath); certErr != nil {
				app.Logger.Warn().Err(certErr).Msg("server: TLS certificate present but unreadable")
			} else {
				app.Logger.Info().Int("daysLeft", daysLeft).Msg("server: TLS certificate ready")
			}
			errCh <- srv.ServeTLS(bindListener, app.Config.Server.TLS.CertPath, app.Config.Server.TLS.KeyPath)
			return
		}
		errCh <- srv.Serve(bindListener)
	}()

	// Block for shutdown signal or fatal error
	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		app.Logger.Info().Msg("initiating graceful shutdown")
		return nil
	case <-app.WSEventManager.ShutdownSignal:
		app.Logger.Info().Msg("server: shutdown requested, initiating graceful shutdown")
		return nil
	}

}

func allowLANFromEnv() bool {
	v := os.Getenv("KAMEHOUSE_ALLOW_LAN")
	return v == "1" || strings.EqualFold(v, "true")
}

// appendListenCorsOrigins añade los orígenes locales/LAN asociados a la dirección real de
// escucha. En modo nube no añade ninguno: solo el origen público (KAMEHOUSE_PUBLIC_URL)
// resuelto por la configuración tiene permiso para CORS, escrituras y WebSocket.
func appendListenCorsOrigins(
	origins []string,
	cloudEnabled bool,
	bindHost string,
	bindPort int,
	allowLAN bool,
	localIPv4Fn func() []string,
) []string {
	if cloudEnabled {
		return origins
	}
	appendUnique := func(dst []string, candidate string) []string {
		for _, existing := range dst {
			if existing == candidate {
				return dst
			}
		}
		return append(dst, candidate)
	}

	origins = appendUnique(origins, fmt.Sprintf("http://%s:%d", bindHost, bindPort))
	if bindHost != "localhost" {
		origins = appendUnique(origins, fmt.Sprintf("http://localhost:%d", bindPort))
	}
	if bindHost != "127.0.0.1" && bindHost != "localhost" {
		origins = appendUnique(origins, fmt.Sprintf("http://127.0.0.1:%d", bindPort))
	}
	if (bindHost == "0.0.0.0" || allowLAN) && localIPv4Fn != nil {
		for _, ip := range localIPv4Fn() {
			origins = appendUnique(origins, fmt.Sprintf("http://%s:%d", ip, bindPort))
		}
	}
	return origins
}

func shutdownHTTPServer(ctx context.Context, srv *http.Server, logger *zerolog.Logger) {
	if err := srv.Shutdown(ctx); err != nil {
		logger.Error().Err(err).Msg("server shutdown error; closing remaining HTTP connections")
		if closeErr := srv.Close(); closeErr != nil {
			logger.Error().Err(closeErr).Msg("server close error")
		}
	}
}

func resolveBindableAddress(host string, port int, strictPort bool, logger *zerolog.Logger) (net.Listener, string, int, error) {
	addr := fmt.Sprintf("%s:%d", host, port)

	// Retry binding to the requested port a few times (helps clear TIME_WAIT from rapid restarts in dev)
	maxRetries := 3
	for i := 0; i < maxRetries; i++ {
		l, err := net.Listen("tcp", addr)
		if err == nil {
			return l, host, port, nil
		}

		errText := err.Error()
		isBusy := strings.Contains(errText, "address already in use") || strings.Contains(errText, "Only one usage")
		if !isBusy {
			if opErr, ok := err.(*net.OpError); ok {
				if sysErr, ok := opErr.Err.(*os.SyscallError); ok {
					// Check for Windows specific error (WSAEADDRINUSE = 10048) or Unix (EADDRINUSE)
					errnoErr := sysErr.Err.Error()
					if strings.Contains(errnoErr, "10048") || strings.Contains(errnoErr, "address already in use") {
						isBusy = true
					}
				}
			}
		}

		if !isBusy {
			return nil, "", 0, err
		}

		if i < maxRetries-1 {
			logger.Warn().
				Int("port", port).
				Int("attempt", i+1).
				Int("max", maxRetries).
				Msg("Port is busy (another instance may be running). Retrying in 500ms...")
			time.Sleep(500 * time.Millisecond)
		}
	}

	if strictPort {
		return nil, "", 0, fmt.Errorf("port %d is busy and fallback is disabled (sidecar de escritorio o modo nube)", port)
	}

	// If still busy, log a final warning before falling back to ephemeral port (port 0)
	logger.Warn().
		Int("port", port).
		Int("attempts", maxRetries).
		Msg("Port is still busy after all attempts. Falling back to an ephemeral port.")
	l2, err2 := net.Listen("tcp", fmt.Sprintf("%s:%d", host, 0))
	if err2 != nil {
		return nil, "", 0, err2
	}
	ephemeralPort := 0
	if ta, ok := l2.Addr().(*net.TCPAddr); ok {
		ephemeralPort = ta.Port
	} else {
		return nil, "", 0, fmt.Errorf("ephemeral listener has unexpected address type %T", l2.Addr())
	}
	return l2, host, ephemeralPort, nil
}
