package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"

	"github.com/labstack/echo/v4"
	"github.com/stretchr/testify/require"
)

func TestMetadataBundleRoundTripBetweenTwoDatabases(t *testing.T) {
	srcApp, _ := setupTestApp(t)
	dstApp, _ := setupTestApp(t)
	srcH := &Handler{App: srcApp}
	dstH := &Handler{App: dstApp}
	e := echo.New()

	// Seed source settings + Drive secrets (which must NOT be exported).
	srcSettings := &models.Settings{BaseModel: models.BaseModel{ID: 1}}
	srcSettings.Library.ScannerProvider = "tmdb"
	srcSettings.Library.TmdbLanguage = "es-ES"
	srcSettings.Library.TmdbApiKey = "secret-tmdb-key"
	srcSettings.GoogleDrive.ClientSecret = "secret-drive-client"
	srcSettings.GoogleDrive.RefreshToken = "secret-drive-refresh"
	_, err := srcApp.Database.UpsertSettings(srcSettings)
	require.NoError(t, err)

	// Seed unrelated LibraryMedia first so destination ID differs from source ID.
	_, err = db.InsertLibraryMedia(dstApp.Database, &models.LibraryMedia{
		Type:         "SHOW",
		TmdbID:       999999,
		TitleSpanish: "Otra Serie",
	})
	require.NoError(t, err)

	media, err := db.InsertLibraryMedia(srcApp.Database, &models.LibraryMedia{
		Type:           "SHOW",
		Format:         "TV",
		Status:         "FINISHED",
		MetadataStatus: "COMPLETE",
		TmdbID:         12971,
		TitleSpanish:   "Dragon Ball Z",
		TitleOriginal:  "Dragon Ball Z",
		Description:    "Descripción completa",
		PosterImage:    "https://image.tmdb.org/t/p/w500/poster.jpg",
		Genres:         json.RawMessage(`["Acción","Animación"]`),
	})
	require.NoError(t, err)

	require.NoError(t, db.UpsertLibrarySeasonBatch(srcApp.Database, []*models.LibrarySeason{{
		LibraryMediaID: media.ID,
		SeasonNumber:   1,
		Title:          "Saga Saiyajin",
	}}, 10))
	require.NoError(t, db.UpsertLibraryEpisodeBatch(srcApp.Database, []*models.LibraryEpisode{{
		LibraryMediaID: media.ID,
		SeasonNumber:   1,
		EpisodeNumber:  1,
		AbsoluteNumber: 1,
		Type:           "REGULAR",
		Title:          "¡Aparece un mini-Goku! Su nombre es Gohan",
		Description:    "Sinopsis del episodio 1",
		SagaName:       "Saga Saiyajin",
		SagaId:         "saiyajin",
	}}, 10))

	require.NoError(t, db.UpsertMetadataCache(srcApp.Database, "tmdb-media-details", "12971", map[string]string{"title": "DBZ"}, time.Hour))
	require.NoError(t, db.UpsertMetadataCache(srcApp.Database, "migrations", "internal_marker", true, 0))
	require.NoError(t, srcApp.Database.Gorm().Create(&models.MetadataCache{
		Provider:  "tmdb-api",
		Key:       "expired-entry",
		Value:     []byte(`{"stale":true}`),
		ExpiresAt: time.Now().Add(-time.Hour),
	}).Error)

	require.NoError(t, srcApp.Database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID:       12971,
		EpisodeNumber: 1,
		OpStart:       10.5,
		OpEnd:         100.5,
		Source:        "manual",
	}).Error)
	require.NoError(t, srcApp.Database.Gorm().Create(&models.MediaFiller{
		MediaID:       12971,
		Provider:      "animefillerlist",
		Slug:          "dragon-ball-z",
		Data:          json.RawMessage(`{"fillerEpisodes":["39"]}`),
		LastFetchedAt: time.Now(),
	}).Error)
	require.NoError(t, srcApp.Database.SetChronologyMomentTime("dbz-raditz", 125))

	// WatchHistory & LocalFile must NEVER be exported.
	require.NoError(t, srcApp.Database.Gorm().Create(&models.WatchHistory{
		AccountID:     1,
		MediaID:       12971,
		EpisodeNumber: 1,
		CurrentTime:   420,
		Duration:      1400,
	}).Error)

	// 1. Export without TMDB key.
	rec := httptest.NewRecorder()
	require.NoError(t, srcH.HandleExportMetadataBundle(e.NewContext(httptest.NewRequest(http.MethodGet, "/api/v1/metadata/export", nil), rec)))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Contains(t, rec.Header().Get("Content-Disposition"), "kamehouse-metadatos.kamehouse")
	require.NotContains(t, rec.Body.String(), "secret-tmdb-key")
	require.NotContains(t, rec.Body.String(), "secret-drive-refresh")
	require.NotContains(t, rec.Body.String(), "internal_marker")
	require.NotContains(t, rec.Body.String(), "expired-entry")

	var bundle MetadataBundle
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &bundle))
	require.Len(t, bundle.Media, 1)
	require.Len(t, bundle.Seasons, 1)
	require.Len(t, bundle.Episodes, 1)
	require.Len(t, bundle.MetadataCache, 1)
	require.Len(t, bundle.SkipTimes, 1)
	require.Len(t, bundle.Fillers, 1)
	require.Equal(t, 125, bundle.ChronologyMomentTimes["dbz-raditz"])

	// 2. Import into destination DB.
	importReq := httptest.NewRequest(http.MethodPost, "/api/v1/metadata/import", strings.NewReader(rec.Body.String()))
	importReq.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	importRec := httptest.NewRecorder()
	require.NoError(t, dstH.HandleImportMetadataBundle(e.NewContext(importReq, importRec)))
	require.Equal(t, http.StatusOK, importRec.Code)

	var importResp struct {
		Data MetadataImportResult `json:"data"`
	}
	require.NoError(t, json.Unmarshal(importRec.Body.Bytes(), &importResp))
	require.Equal(t, 1, importResp.Data.Media)
	require.Equal(t, 1, importResp.Data.Seasons)
	require.Equal(t, 1, importResp.Data.Episodes)
	require.Equal(t, 1, importResp.Data.CacheEntries)
	require.Equal(t, 1, importResp.Data.SkipTimes)
	require.Equal(t, 1, importResp.Data.Fillers)
	require.Equal(t, 1, importResp.Data.ChronologyMomentTimes)
	require.True(t, importResp.Data.SettingsUpdated)

	// Verify parent remapping in destination DB (ID != src ID, yet episode points to imported media).
	dstMedia, err := db.GetLibraryMediaByTmdbIdAndType(dstApp.Database, 12971, "SHOW")
	require.NoError(t, err)
	require.NotNil(t, dstMedia)
	require.NotEqual(t, media.ID, dstMedia.ID)

	var dstEp models.LibraryEpisode
	require.NoError(t, dstApp.Database.Gorm().Where("library_media_id = ? AND episode_number = 1", dstMedia.ID).First(&dstEp).Error)
	require.Equal(t, "¡Aparece un mini-Goku! Su nombre es Gohan", dstEp.Title)

	var dstHistoryCount int64
	require.NoError(t, dstApp.Database.Gorm().Model(&models.WatchHistory{}).Count(&dstHistoryCount).Error)
	require.Zero(t, dstHistoryCount)

	dstSettings, err := dstApp.Database.GetStoredSettings()
	require.NoError(t, err)
	require.Equal(t, "es-ES", dstSettings.Library.TmdbLanguage)
	require.Empty(t, dstSettings.Library.TmdbApiKey)

	// 3. Export with ?includeTmdbKey=true includes the key when requested.
	recWithKey := httptest.NewRecorder()
	require.NoError(t, srcH.HandleExportMetadataBundle(e.NewContext(httptest.NewRequest(http.MethodGet, "/api/v1/metadata/export?includeTmdbKey=true", nil), recWithKey)))
	require.Equal(t, http.StatusOK, recWithKey.Code)
	require.Contains(t, recWithKey.Body.String(), "secret-tmdb-key")
}
