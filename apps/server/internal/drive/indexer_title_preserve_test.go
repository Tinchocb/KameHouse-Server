package drive

import (
	"context"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
	"kamehouse/internal/database/models"
)

func TestIndexDriveFilesPreservesImportedEpisodeTitle(t *testing.T) {
	gormDB, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, gormDB.AutoMigrate(&models.LibraryMedia{}, &models.LibraryEpisode{}, &models.LocalFile{}))

	media := &models.LibraryMedia{
		Type:         "SHOW",
		Format:       "TV",
		TmdbID:       12971,
		TitleSpanish: "Dragon Ball Z",
	}
	require.NoError(t, gormDB.Create(media).Error)
	require.NoError(t, gormDB.Create(&models.LibraryEpisode{
		LibraryMediaID: media.ID,
		SeasonNumber:   1,
		EpisodeNumber:  1,
		AbsoluteNumber: 1,
		Type:           "REGULAR",
		Title:          "¡Aparece un mini-Goku! Su nombre es Gohan",
	}).Error)

	// Scan a Drive file without episode title in its filename ("Dragon Ball Z - 01.mkv").
	_, err = IndexDriveFiles(context.Background(), gormDB, []DriveFile{{
		ID:           "file-dbz-01",
		Name:         "Dragon Ball Z - 01.mkv",
		RelativePath: "Dragon Ball Z/Dragon Ball Z - 01.mkv",
		MimeType:     "video/x-matroska",
		Size:         1024,
		ModifiedTime: time.Now(),
	}}, IndexHooks{})
	require.NoError(t, err)

	var ep models.LibraryEpisode
	require.NoError(t, gormDB.Where("library_media_id = ? AND episode_number = 1", media.ID).First(&ep).Error)
	require.Equal(t, "¡Aparece un mini-Goku! Su nombre es Gohan", ep.Title)
}
