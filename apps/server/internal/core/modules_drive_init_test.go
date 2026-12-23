package core

import (
	"context"
	"testing"

	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"

	"kamehouse/internal/api/metadata_provider"
	"kamehouse/internal/api/tmdb"
	"kamehouse/internal/continuity"
	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/drive"
	"kamehouse/internal/mediastream"
	"kamehouse/internal/util/filecache"
)

func TestInitOrRefreshMediastreamSettingsDoesNotReinitializeDriveClient(t *testing.T) {
	l := zerolog.Nop()
	tmp := t.TempDir()
	database, err := db.NewDatabase(context.Background(), tmp, "drive-init-test", &l)
	require.NoError(t, err)
	t.Cleanup(func() {
		database.Shutdown()
		_ = database.Close()
	})

	s := &models.Settings{
		BaseModel: models.BaseModel{ID: 1},
		GoogleDrive: models.GoogleDriveSettings{
			Enabled:      true,
			ClientID:     "test-client-id",
			ClientSecret: "test-client-secret",
			RefreshToken: "test-refresh-token",
			FolderID:     "test-folder-id",
			FolderName:   "Anime",
		},
	}
	_, err = database.UpsertSettings(s)
	require.NoError(t, err)

	cacheDir := t.TempDir()
	transcodeDir := t.TempDir()
	fc, err := filecache.NewCacher(cacheDir)
	require.NoError(t, err)
	t.Cleanup(func() { _ = fc.Close() })

	cfg := &Config{}
	cfg.Cache.Dir = cacheDir
	cfg.Cache.TranscodeDir = transcodeDir

	tmdbClient := tmdb.NewClient("", "es-MX")
	prov := metadata_provider.NewDynamicProvider(metadata_provider.NewProvider(&metadata_provider.NewProviderImplOptions{
		Logger:     &l,
		Database:   database,
		TMDBClient: tmdbClient,
	}))
	t.Cleanup(func() { _ = prov.Close() })

	repo := mediastream.NewRepository(&mediastream.NewRepositoryOptions{Logger: &l, FileCacher: fc})
	t.Cleanup(repo.OnCleanup)

	app := &App{
		CoreServices: CoreServices{
			Config:     cfg,
			Database:   database,
			Logger:     &l,
			FileCacher: fc,
		},
		StreamingServices: StreamingServices{
			MediastreamRepository: repo,
			DriveService:          drive.NewService(&l),
		},
		Metadata: MetadataProviders{
			tmdbClient: tmdbClient,
			Provider:   prov,
		},
		ContinuityManager: continuity.NewManager(&continuity.NewManagerOptions{
			FileCacher: fc,
			Logger:     &l,
			Database:   database,
		}),
	}
	t.Cleanup(func() {
		if app.DriveService != nil {
			_ = app.DriveService.UpdateConfig(false, "", "", "", "", "")
		}
	})

	app.InitOrRefreshModules()
	firstClient, err := app.DriveService.GetClient()
	require.NoError(t, err)
	require.NotNil(t, firstClient)

	app.InitOrRefreshMediastreamSettings()
	secondClient, err := app.DriveService.GetClient()
	require.NoError(t, err)
	require.Same(t, firstClient, secondClient, "InitOrRefreshMediastreamSettings must not close and reinitialize DriveService")
}
