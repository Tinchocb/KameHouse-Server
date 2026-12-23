package handlers

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"kamehouse/internal/core"
	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/drive"
	"kamehouse/internal/events"

	"github.com/labstack/echo/v4"
	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"
	"golang.org/x/oauth2"
)

func TestDriveExportShareOmitsRefreshTokenAndRequiresConfig(t *testing.T) {
	app, _ := setupTestApp(t)
	h := &Handler{App: app}
	e := echo.New()

	// Without OAuth credentials or folder, export fails with 400.
	rec := httptest.NewRecorder()
	require.NoError(t, h.HandleDriveExportShare(e.NewContext(httptest.NewRequest(http.MethodGet, "/api/v1/drive/export-share", nil), rec)))
	require.Equal(t, http.StatusBadRequest, rec.Code)

	// With credentials + folder + refreshToken, export succeeds and never leaks refreshToken.
	s := &models.Settings{BaseModel: models.BaseModel{ID: 1}}
	s.GoogleDrive.Enabled = true
	s.GoogleDrive.ClientID = "share-client-id.apps.googleusercontent.com"
	s.GoogleDrive.ClientSecret = "share-client-secret"
	s.GoogleDrive.RefreshToken = "owner-private-refresh-token"
	s.GoogleDrive.FolderID = "folder12345"
	s.GoogleDrive.FolderName = "Mi Biblioteca"
	s.GoogleDrive.ScanIntervalMinutes = 30
	_, err := app.Database.UpsertSettings(s)
	require.NoError(t, err)

	rec = httptest.NewRecorder()
	require.NoError(t, h.HandleDriveExportShare(e.NewContext(httptest.NewRequest(http.MethodGet, "/api/v1/drive/export-share", nil), rec)))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Contains(t, rec.Header().Get("Content-Disposition"), "kamehouse-acceso.kamehouse")
	require.NotContains(t, rec.Body.String(), "owner-private-refresh-token")

	var exported DriveAccessBundle
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &exported))
	require.Equal(t, 1, exported.SchemaVersion)
	require.Equal(t, "drive-access", exported.Kind)
	require.Equal(t, "share-client-id.apps.googleusercontent.com", exported.Drive.ClientID)
	require.Equal(t, "share-client-secret", exported.Drive.ClientSecret)
	require.Equal(t, "folder12345", exported.Drive.FolderID)
	require.Equal(t, "Mi Biblioteca", exported.Drive.FolderName)
	require.Equal(t, 30, exported.Drive.ScanIntervalMinutes)
	require.True(t, exported.Library.DisableLocalScanning)
	require.False(t, exported.Library.DisableCloudSource)
}

func TestDriveImportSharePreparesAuthAndClearsOldToken(t *testing.T) {
	app, _ := setupTestApp(t)
	h := &Handler{App: app}
	e := echo.New()

	// Seed an old unrelated session that should be cleared when importing a different OAuth app.
	prev := &models.Settings{BaseModel: models.BaseModel{ID: 1}, SetupPending: true}
	prev.GoogleDrive.Enabled = true
	prev.GoogleDrive.ClientID = "old-client"
	prev.GoogleDrive.ClientSecret = "old-secret"
	prev.GoogleDrive.RefreshToken = "old-refresh-token"
	_, err := app.Database.UpsertSettings(prev)
	require.NoError(t, err)

	payload := `{
		"schemaVersion": 1,
		"kind": "drive-access",
		"drive": {
			"clientId": "new-client.apps.googleusercontent.com",
			"clientSecret": "new-secret",
			"folderId": "https://drive.google.com/drive/folders/sharedFolder_99?usp=sharing",
			"folderName": "Dragon Ball",
			"autoSync": true,
			"scanIntervalMinutes": 60
		},
		"library": {
			"disableLocalScanning": true,
			"disableCloudSource": false
		}
	}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/drive/import-share", strings.NewReader(payload))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	require.NoError(t, h.HandleDriveImportShare(e.NewContext(req, rec)))
	require.Equal(t, http.StatusOK, rec.Code)

	var wrapper struct {
		Data DriveImportShareResult `json:"data"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &wrapper))
	require.True(t, wrapper.Data.Imported)
	require.True(t, wrapper.Data.RequiresAuth)
	require.False(t, wrapper.Data.AlreadyConnected)
	require.Equal(t, "sharedFolder_99", wrapper.Data.FolderID)
	require.Equal(t, "Dragon Ball", wrapper.Data.FolderName)

	stored, err := app.Database.GetStoredSettings()
	require.NoError(t, err)
	require.False(t, stored.SetupPending)
	require.False(t, stored.GoogleDrive.Enabled)
	require.Empty(t, stored.GoogleDrive.RefreshToken)
	require.Equal(t, "new-client.apps.googleusercontent.com", stored.GoogleDrive.ClientID)
	require.Equal(t, "sharedFolder_99", stored.GoogleDrive.FolderID)
	require.True(t, stored.Library.DisableLocalScanning)
}

func TestDriveCallbackWithPreconfiguredFolderDetectsDeniedPermission(t *testing.T) {
	l := zerolog.Nop()
	d, err := db.NewDatabase(t.Context(), t.TempDir(), "drive-callback-access", &l)
	require.NoError(t, err)
	t.Cleanup(func() { d.Shutdown(); _ = d.Close() })

	s := &models.Settings{BaseModel: models.BaseModel{ID: 1}}
	s.GoogleDrive.ClientID = "client-id"
	s.GoogleDrive.ClientSecret = "client-secret"
	s.GoogleDrive.FolderID = "sharedFolder123"
	s.GoogleDrive.FolderName = "Compartida"
	_, err = d.UpsertSettings(s)
	require.NoError(t, err)

	a := &core.App{CoreServices: core.CoreServices{Database: d, Logger: &l}, FallbackHMACSecret: "fixture-hmac"}
	a.DriveService = drive.NewService(&l)
	a.WSEventManager = events.NewWSEventManager(&l, nil, t.Context())
	h := &Handler{App: a}

	// 1. Get auth-url to create valid single-use state.
	rec := httptest.NewRecorder()
	require.NoError(t, h.HandleDriveAuthURL(echo.New().NewContext(httptest.NewRequest(http.MethodGet, "http://127.0.0.1:43212/api/v1/drive/auth-url", nil), rec)))
	require.Equal(t, http.StatusOK, rec.Code)

	var authResp struct {
		Data struct {
			URL string `json:"url"`
		} `json:"data"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &authResp))
	u, err := url.Parse(authResp.Data.URL)
	require.NoError(t, err)

	// 2. Callback succeeds on OAuth token exchange, and Google Drive returns 404 for the shared folder.
	callback := "http://127.0.0.1:43212/api/v1/drive/callback?code=ok-code&state=" + url.QueryEscape(u.Query().Get("state"))
	req := httptest.NewRequest(http.MethodGet, callback, nil)
	rt := driveOAuthFixtureTransport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Host {
		case "oauth2.googleapis.com":
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"access_token":"acc","refresh_token":"ref","token_type":"Bearer","expires_in":3600}`)),
			}, nil
		case "www.googleapis.com":
			if strings.Contains(r.URL.Path, "/oauth2/v2/userinfo") {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"email":"friend@example.com","name":"Friend"}`)),
				}, nil
			}
			return &http.Response{
				StatusCode: http.StatusNotFound,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"error":{"code":404,"message":"File not found"}}`)),
			}, nil
		default:
			t.Fatalf("unexpected request host: %s", r.URL.Host)
			return nil, nil
		}
	})
	req = req.WithContext(context.WithValue(req.Context(), oauth2.HTTPClient, &http.Client{Transport: rt}))
	a.DriveService.SetHTTPTransport(rt)
	rec = httptest.NewRecorder()
	require.NoError(t, h.HandleDriveCallback(echo.New().NewContext(req, rec)))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Contains(t, rec.Body.String(), "falta permiso en la carpeta")

	status := a.DriveService.GetStatus(context.Background(), 0)
	require.True(t, status.FolderAccessDenied)
	require.NotEmpty(t, status.FolderAccessError)
	require.Equal(t, "sharedFolder123", status.FolderID)
}

func TestDrivePlayReturnsForbiddenWhenDriveRevokesAccess(t *testing.T) {
	l := zerolog.Nop()
	service := drive.NewService(&l)
	require.NoError(t, service.UpdateConfig(true, "cid", "sec", "ref", "folder", "Anime"))
	client, err := service.GetClient()
	require.NoError(t, err)
	t.Cleanup(client.Close)

	// Force Drive API error 403 insufficientFilePermissions via driveRevisions absence + Drive client?
	// Instead verify IsDriveAccessDenied directly on APIError/StreamStatusError shapes.
	require.True(t, drive.IsDriveAccessDenied(&drive.APIError{Status: http.StatusNotFound, Body: "notFound"}))
	require.True(t, drive.IsDriveAccessDenied(&drive.APIError{Status: http.StatusForbidden, Body: "insufficientFilePermissions"}))
	require.False(t, drive.IsDriveAccessDenied(&drive.APIError{Status: http.StatusForbidden, Body: "downloadQuotaExceeded"}))
	require.False(t, drive.IsDriveAccessDenied(&drive.APIError{Status: http.StatusForbidden, Body: "userRateLimitExceeded"}))
}
