package drive

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
)

// Service coordinates Google Drive configuration and streaming operations.
type Service struct {
	mu               sync.RWMutex
	client           *Client
	clientID         string
	clientSecret     string
	refreshToken     string
	folderID         string
	folderName       string
	enabled          bool
	isScanning       bool
	progress         *ScanProgress
	lastRun          scanRun
	cachedEmail      string
	cachedName       string
	userInfoCachedAt time.Time
	// authExpiredAt: cuándo se vio por última vez invalid_grant. Evita llamar a Google
	// en cada reproducción mientras el refresh token sigue revocado.
	authExpiredAt      time.Time
	folderAccessDenied bool
	folderAccessError  string
	httpTransport      http.RoundTripper
	logger             *zerolog.Logger
}

// SetHTTPTransport overrides the underlying HTTP RoundTripper used when building Drive clients.
// Intended for tests that intercept Google OAuth/Drive API calls.
func (s *Service) SetHTTPTransport(rt http.RoundTripper) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.httpTransport = rt
}

// authExpiredCacheTTL es cuánto se recuerda que Google rechazó el refresh token.
const authExpiredCacheTTL = 45 * time.Second

func NewService(logger *zerolog.Logger) *Service {
	return &Service{
		logger: logger,
	}
}

// CleanFolderID extracts the raw Google Drive folder ID if a full URL was provided.
func CleanFolderID(input string) string {
	input = strings.TrimSpace(input)
	if strings.Contains(input, "drive.google.com") || strings.Contains(input, "/folders/") {
		parts := strings.Split(input, "/folders/")
		if len(parts) > 1 {
			id := parts[1]
			if idx := strings.IndexAny(id, "?&#/"); idx != -1 {
				id = id[:idx]
			}
			return strings.TrimSpace(id)
		}
	}
	return input
}

// UpdateConfig updates the Google Drive service configuration and rebuilds the active client.
func (s *Service) UpdateConfig(enabled bool, clientID, clientSecret, refreshToken, folderID, folderName string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.client != nil {
		s.client.Close()
	}

	s.enabled = enabled
	s.clientID = strings.TrimSpace(clientID)
	s.clientSecret = strings.TrimSpace(clientSecret)
	s.refreshToken = strings.TrimSpace(refreshToken)
	s.folderID = CleanFolderID(folderID)
	s.folderName = strings.TrimSpace(folderName)
	s.cachedEmail = ""
	s.cachedName = ""
	s.userInfoCachedAt = time.Time{}
	s.authExpiredAt = time.Time{}
	s.folderAccessDenied = false
	s.folderAccessError = ""

	if !enabled || s.clientID == "" || s.clientSecret == "" || s.refreshToken == "" {
		s.client = nil
		return nil
	}

	client, err := newClientWithTransport(s.clientID, s.clientSecret, s.refreshToken, s.logger, s.httpTransport)
	if err != nil {
		s.client = nil
		return fmt.Errorf("failed to initialize drive client: %w", err)
	}

	s.client = client
	s.logger.Info().Str("folderId", s.folderID).Msg("drive: Google Drive client initialized successfully")
	return nil
}

// GetClient returns the currently initialized client, or error if not configured.
func (s *Service) GetClient() (*Client, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if !s.enabled || s.client == nil {
		return nil, fmt.Errorf("google drive integration is not enabled or credentials not configured")
	}
	return s.client, nil
}

// IsEnabled returns true if Google Drive integration is enabled.
func (s *Service) IsEnabled() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enabled && s.client != nil && s.folderID != ""
}

// GetFolderID returns the configured root folder ID.
func (s *Service) GetFolderID() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.folderID
}

// TryStartScan atomically marks a scan as running and resets the progress snapshot.
// It returns false if another scan is already in progress.
func (s *Service) TryStartScan() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.isScanning {
		return false
	}
	s.isScanning = true
	s.progress = &ScanProgress{
		Phase:     ScanPhaseListing,
		StartedAt: time.Now(),
		Series:    []ScanSeriesCount{},
		Items:     []ScanItem{},
	}
	return true
}

// FinishScan clears the running flag, keeping the final progress snapshot for the UI.
func (s *Service) FinishScan() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.isScanning = false
}

// IsDriveAuthFailure reports whether an error string from Google OAuth2 / Drive API
// indicates an expired/revoked refresh token or missing drive.readonly scope.
func IsDriveAuthFailure(msg string) bool {
	return strings.Contains(msg, "invalid_grant") ||
		strings.Contains(msg, "ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
		strings.Contains(msg, "insufficientPermissions")
}

// updateProgress mutates the progress snapshot under the service lock.
func (s *Service) updateProgress(fn func(p *ScanProgress)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.progress != nil {
		fn(s.progress)
		if IsDriveAuthFailure(s.progress.Error) {
			s.cachedEmail = ""
			s.cachedName = ""
			s.userInfoCachedAt = time.Time{}
			s.authExpiredAt = time.Now()
		}
	}
}

// NoteAuthError clears cached account status and marks auth expired when Google
// returns invalid_grant or ACCESS_TOKEN_SCOPE_INSUFFICIENT.
func (s *Service) NoteAuthError(err error) bool {
	if err == nil || !IsDriveAuthFailure(err.Error()) {
		return false
	}
	s.mu.Lock()
	s.cachedEmail = ""
	s.cachedName = ""
	s.userInfoCachedAt = time.Time{}
	s.authExpiredAt = time.Now()
	s.mu.Unlock()
	return true
}

// SetFolderAccessError records or clears whether the connected account lacks access
// to the configured shared Drive folder.
func (s *Service) SetFolderAccessError(denied bool, msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.folderAccessDenied = denied
	if denied {
		s.folderAccessError = strings.TrimSpace(msg)
	} else {
		s.folderAccessError = ""
	}
}

// GetProgress returns a copy of the current (or last) scan progress, or nil.
func (s *Service) GetProgress() *ScanProgress {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.progress.Clone()
}

// GetStatus checks Google Drive connectivity and returns the current status.
func (s *Service) GetStatus(ctx context.Context, indexedEpisodes int) *DriveStatus {
	s.mu.RLock()
	client := s.client
	enabled := s.enabled
	folderID := s.folderID
	folderName := s.folderName
	folderAccessDenied := s.folderAccessDenied
	folderAccessError := s.folderAccessError
	isScanning := s.isScanning
	cachedEmail := s.cachedEmail
	cachedName := s.cachedName
	progress := s.progress.Clone()
	scopeMissing := progress != nil && (strings.Contains(progress.Error, "ACCESS_TOKEN_SCOPE_INSUFFICIENT") || strings.Contains(progress.Error, "insufficientPermissions"))
	authInvalid := (!s.authExpiredAt.IsZero() && time.Since(s.authExpiredAt) < authExpiredCacheTTL) ||
		(progress != nil && IsDriveAuthFailure(progress.Error))
	cacheValid := !authInvalid && cachedEmail != "" && time.Since(s.userInfoCachedAt) < 10*time.Minute
	s.mu.RUnlock()

	status := &DriveStatus{
		Connected:          false,
		FolderID:           folderID,
		FolderName:         folderName,
		FolderAccessDenied: folderAccessDenied,
		FolderAccessError:  folderAccessError,
		IndexedEpisodes:    indexedEpisodes,
		IsScanning:         isScanning,
		Progress:           progress,
	}

	if !enabled || client == nil {
		return status
	}

	// userinfo succeeds even when the user left drive.readonly unchecked on Google's
	// consent screen; surface the missing Drive scope instead of reporting Connected=true.
	if scopeMissing {
		status.Error = "Falta el permiso de archivos de Google Drive (drive.readonly). Reconectá Google Drive y tildá la casilla de acceso a archivos."
		return status
	}

	if cacheValid {
		status.Connected = true
		status.UserEmail = cachedEmail
		status.DisplayName = cachedName
		return status
	}

	email, name, err := client.GetUserInfo(ctx)
	if err != nil {
		s.mu.Lock()
		if s.client == client {
			s.cachedEmail = ""
			s.cachedName = ""
			s.userInfoCachedAt = time.Time{}
		}
		s.mu.Unlock()

		status.Error = err.Error()
		return status
	}

	s.mu.Lock()
	// A completed request belongs to the client snapshot that issued it. A
	// config reload may have installed another account while HTTP was in flight.
	if s.client == client {
		s.cachedEmail = email
		s.cachedName = name
		s.userInfoCachedAt = time.Now()
	}
	s.mu.Unlock()

	status.Connected = true
	status.UserEmail = email
	status.DisplayName = name
	return status
}

// HasRecentAuthFailure indica (sin llamar a Google) si hace poco se registró un
// rechazo de autenticación (invalid_grant o falta de scope). Evita un viaje extra
// a /userinfo en la ruta crítica de reproducción cuando el siguiente llamado a la
// API de Drive ya valida el token.
func (s *Service) HasRecentAuthFailure() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return !s.authExpiredAt.IsZero() && time.Since(s.authExpiredAt) < authExpiredCacheTTL
}

// AuthExpired indica si Google rechazó el refresh token (invalid_grant: vencido o
// revocado). Otros fallos (red, cuota) no cuentan. Reusa el estado de usuario, que
// se cachea 10 min cuando es válido, así que no suma una llamada a Google por pedido.
func (s *Service) AuthExpired(ctx context.Context) bool {
	s.mu.RLock()
	client := s.client
	enabled := s.enabled && client != nil && s.folderID != ""
	recent := !s.authExpiredAt.IsZero() && time.Since(s.authExpiredAt) < authExpiredCacheTTL
	s.mu.RUnlock()
	if !enabled {
		return false
	}
	if recent {
		return true
	}
	st := s.GetStatus(ctx, 0)
	expired := !st.Connected && strings.Contains(st.Error, "invalid_grant")
	s.mu.Lock()
	if s.client != client {
		// A failure from an old token must not mark the new account as expired.
		expired = false
	} else if expired {
		s.authExpiredAt = time.Now()
	}
	s.mu.Unlock()
	return expired
}

// StreamMedia delegates media streaming to the active Drive client.
// The caller is responsible for closing the returned Response.Body.
func (s *Service) StreamMedia(ctx context.Context, fileID string, rangeHeader string) (*http.Response, error) {
	client, err := s.GetClient()
	if err != nil {
		return nil, err
	}

	return client.GetMediaStream(ctx, fileID, rangeHeader)
}
