package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"kamehouse/internal/drive"

	"github.com/labstack/echo/v4"
)

const (
	shareBundleSchemaVersion = 1
	driveAccessBundleKind    = "drive-access"
	maxDriveShareBundleBytes = 2 << 20 // 2 MiB
)

// DriveAccessBundle packages the OAuth application credentials and shared folder
// configuration so another user can sign in with their own Google account without
// receiving the exporter's refresh token.
type DriveAccessBundle struct {
	SchemaVersion int                      `json:"schemaVersion"`
	Kind          string                   `json:"kind"`
	ExportedAt    time.Time                `json:"exportedAt"`
	Drive         DriveAccessBundleDrive   `json:"drive"`
	Library       DriveAccessBundleLibrary `json:"library"`
}

type DriveAccessBundleDrive struct {
	ClientID            string `json:"clientId"`
	ClientSecret        string `json:"clientSecret"`
	FolderID            string `json:"folderId"`
	FolderName          string `json:"folderName,omitempty"`
	AutoSync            bool   `json:"autoSync"`
	ScanIntervalMinutes int    `json:"scanIntervalMinutes"`
}

type DriveAccessBundleLibrary struct {
	DisableLocalScanning bool `json:"disableLocalScanning"`
	DisableCloudSource   bool `json:"disableCloudSource"`
}

// DriveImportShareResult describes the outcome of importing a DriveAccessBundle.
type DriveImportShareResult struct {
	Imported           bool   `json:"imported"`
	FolderID           string `json:"folderId"`
	FolderName         string `json:"folderName"`
	RequiresAuth       bool   `json:"requiresAuth"`
	AlreadyConnected   bool   `json:"alreadyConnected"`
	ScanStarted        bool   `json:"scanStarted"`
	FolderAccessDenied bool   `json:"folderAccessDenied,omitempty"`
	FolderAccessError  string `json:"folderAccessError,omitempty"`
}

// HandleDriveExportShare exports a shareable .kamehouse access file without user tokens.
//
//	@summary exports a shareable Google Drive access file without user tokens.
//	@route /api/v1/drive/export-share [GET]
//	@returns file
func (h *Handler) HandleDriveExportShare(c echo.Context) error {
	settings, err := h.App.Database.GetSettings()
	if err != nil {
		return h.RespondWithError(c, err)
	}
	if settings == nil {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("Configura Google Drive y elige una carpeta antes de exportar el acceso"))
	}

	clientID := strings.TrimSpace(settings.GoogleDrive.ClientID)
	clientSecret := strings.TrimSpace(settings.GoogleDrive.ClientSecret)
	folderID := drive.CleanFolderID(settings.GoogleDrive.FolderID)
	if clientID == "" || clientSecret == "" || folderID == "" || !drive.ValidFileID(folderID) {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("Configura Google Drive y elige una carpeta antes de exportar el acceso"))
	}

	intervalMinutes := int(drive.ScanInterval(settings.GoogleDrive.ScanIntervalMinutes) / time.Minute)
	bundle := DriveAccessBundle{
		SchemaVersion: shareBundleSchemaVersion,
		Kind:          driveAccessBundleKind,
		ExportedAt:    time.Now().UTC(),
		Drive: DriveAccessBundleDrive{
			ClientID:            clientID,
			ClientSecret:        clientSecret,
			FolderID:            folderID,
			FolderName:          strings.TrimSpace(settings.GoogleDrive.FolderName),
			AutoSync:            !settings.GoogleDrive.DisableAutoSync,
			ScanIntervalMinutes: intervalMinutes,
		},
		Library: DriveAccessBundleLibrary{
			DisableLocalScanning: true,
			DisableCloudSource:   false,
		},
	}

	payload, err := json.MarshalIndent(bundle, "", "  ")
	if err != nil {
		return h.RespondWithError(c, err)
	}

	res := c.Response()
	res.Header().Set("Content-Type", "application/json; charset=utf-8")
	res.Header().Set("Content-Disposition", `attachment; filename="kamehouse-acceso.kamehouse"`)
	res.Header().Set("Cache-Control", "no-store")
	return c.Blob(http.StatusOK, "application/json; charset=utf-8", payload)
}

// HandleDriveImportShare imports a .kamehouse Drive access bundle and prepares OAuth login.
//
//	@summary imports a Google Drive access bundle and prepares OAuth login.
//	@route /api/v1/drive/import-share [POST]
//	@returns handlers.DriveImportShareResult
func (h *Handler) HandleDriveImportShare(c echo.Context) error {
	raw, err := io.ReadAll(http.MaxBytesReader(c.Response().Writer, c.Request().Body, maxDriveShareBundleBytes))
	if err != nil {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("No se pudo leer el archivo de acceso"))
	}

	var bundle DriveAccessBundle
	if err := json.Unmarshal(raw, &bundle); err != nil {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("El archivo de acceso no tiene un formato JSON válido"))
	}

	if bundle.SchemaVersion != shareBundleSchemaVersion || bundle.Kind != driveAccessBundleKind {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("Este archivo no es un paquete de acceso a Google Drive válido"))
	}

	clientID := strings.TrimSpace(bundle.Drive.ClientID)
	clientSecret := strings.TrimSpace(bundle.Drive.ClientSecret)
	folderID := drive.CleanFolderID(bundle.Drive.FolderID)
	folderName := strings.TrimSpace(bundle.Drive.FolderName)
	if clientID == "" || clientSecret == "" || folderID == "" || !drive.ValidFileID(folderID) {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("El archivo de acceso está incompleto o la carpeta no es válida"))
	}

	eff, err := h.App.Database.GetSettings()
	if err != nil {
		return h.RespondWithError(c, err)
	}
	prev, err := h.App.Database.GetStoredSettings()
	if err != nil {
		return h.RespondWithError(c, err)
	}

	sameOAuthApp := eff != nil &&
		strings.TrimSpace(eff.GoogleDrive.ClientID) == clientID &&
		strings.TrimSpace(eff.GoogleDrive.ClientSecret) == clientSecret &&
		strings.TrimSpace(prev.GoogleDrive.RefreshToken) != "" &&
		prev.GoogleDrive.Enabled

	updated := *prev
	updated.ID = 1
	updated.GoogleDrive.ClientID = clientID
	updated.GoogleDrive.ClientSecret = clientSecret
	updated.GoogleDrive.FolderID = folderID
	updated.GoogleDrive.FolderName = folderName
	updated.GoogleDrive.DisableAutoSync = !bundle.Drive.AutoSync
	if bundle.Drive.ScanIntervalMinutes > 0 {
		updated.GoogleDrive.ScanIntervalMinutes = drive.NormalizeScanIntervalMinutes(bundle.Drive.ScanIntervalMinutes)
	}
	if !sameOAuthApp {
		updated.GoogleDrive.RefreshToken = ""
		updated.GoogleDrive.Enabled = false
	}
	updated.Library.DisableLocalScanning = bundle.Library.DisableLocalScanning
	updated.Library.DisableCloudSource = bundle.Library.DisableCloudSource
	updated.SetupPending = false
	updated.UpdatedAt = time.Now()

	saved, err := h.App.Database.UpsertSettings(&updated)
	if err != nil {
		return h.RespondWithError(c, err)
	}

	h.applyDriveConfig()
	h.invalidateSettingsCache()
	if h.App.WSEventManager != nil {
		h.App.WSEventManager.SendEvent("settings", saved.Redacted())
	}
	if h.App.ContinuityManager != nil {
		h.App.InitOrRefreshModules()
	}

	result := DriveImportShareResult{
		Imported:         true,
		FolderID:         folderID,
		FolderName:       folderName,
		RequiresAuth:     !sameOAuthApp,
		AlreadyConnected: sameOAuthApp,
	}

	if sameOAuthApp && h.App.DriveService != nil {
		if client, err := h.driveClient(); err == nil {
			verifyCtx, cancel := context.WithTimeout(c.Request().Context(), 8*time.Second)
			folder, getErr := client.GetFolder(verifyCtx, folderID)
			cancel()
			if getErr == nil {
				h.App.DriveService.SetFolderAccessError(false, "")
				if folder.Name != "" && folder.Name != folderName {
					result.FolderName = folder.Name
					h.updateDriveFolderName(folder.Name)
				}
				result.ScanStarted = h.startDriveScan(false) == nil
			} else if drive.IsDriveAccessDenied(getErr) {
				msg := "Tu cuenta se conectó, pero todavía no tiene permiso para acceder a esta carpeta. Pide al dueño que la comparta contigo en Google Drive y pulsa «Sincronizar ahora»."
				h.App.DriveService.SetFolderAccessError(true, msg)
				result.FolderAccessDenied = true
				result.FolderAccessError = msg
			} else {
				result.ScanStarted = h.startDriveScan(false) == nil
			}
		}
	}

	return h.RespondWithData(c, result)
}

func (h *Handler) updateDriveFolderName(folderName string) {
	if folderName == "" {
		return
	}
	stored, err := h.App.Database.GetStoredSettings()
	if err != nil || stored == nil {
		return
	}
	cp := *stored
	cp.GoogleDrive.FolderName = folderName
	if saved, err := h.App.Database.UpsertSettings(&cp); err == nil {
		h.applyDriveConfig()
		h.invalidateSettingsCache()
		if h.App.WSEventManager != nil {
			h.App.WSEventManager.SendEvent("settings", saved.Redacted())
		}
	}
}
