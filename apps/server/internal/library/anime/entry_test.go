package anime

import (
	"fmt"
	"testing"

	"kamehouse/internal/api/metadata"
	"kamehouse/internal/api/metadata_provider"
	"kamehouse/internal/database/models"
	"kamehouse/internal/database/models/dto"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestHydrateEntryEpisodeData_MultiSeasonNoDuplicateFirstSaga(t *testing.T) {
	// Mirrors Dragon Ball Z / Kai where TMDB splits seasons (Season 1..N) and resets
	// EpisodeNumber to 1 in each season while Episode/AbsoluteEpisodeNumber remain flat.
	animeMeta := &metadata.AnimeMetadata{
		EpisodeCount: 6,
		SpecialCount: 1,
		Episodes: map[string]*metadata.EpisodeMetadata{
			"S1": {
				Episode:       "S1",
				EpisodeNumber: 1,
				SeasonNumber:  0,
				Title:         "Especial de Bardock",
			},
			"1": {
				Episode:               "1",
				EpisodeNumber:         1,
				SeasonNumber:          1,
				AbsoluteEpisodeNumber: 1,
				Title:                 "¡Aparece un mini Goku! Su nombre es Gohan",
				SagaId:                "saiyajin",
				SagaName:              "Saga de los Saiyajin",
			},
			"2": {
				Episode:               "2",
				EpisodeNumber:         2,
				SeasonNumber:          1,
				AbsoluteEpisodeNumber: 2,
				Title:                 "¡El guerrero más fuerte de la historia!",
				SagaId:                "saiyajin",
				SagaName:              "Saga de los Saiyajin",
			},
			"3": {
				Episode:               "3",
				EpisodeNumber:         3,
				SeasonNumber:          1,
				AbsoluteEpisodeNumber: 3,
				Title:                 "¡Esta es la combinación más fuerte!",
				SagaId:                "saiyajin",
				SagaName:              "Saga de los Saiyajin",
			},
			"36": {
				Episode:               "36",
				EpisodeNumber:         1, // Resets to 1 in TMDB Season 2
				SeasonNumber:          2,
				AbsoluteEpisodeNumber: 36,
				Title:                 "¡Rumbo al planeta Namek!",
				SagaId:                "namek-freezer",
				SagaName:              "Saga Namek y Freezer",
			},
			"40": {
				Episode:               "40",
				EpisodeNumber:         5, // Season 2 Ep 5
				SeasonNumber:          2,
				AbsoluteEpisodeNumber: 40,
				Title:                 "¡Una nueva amenaza en Namek!",
				SagaId:                "namek-freezer",
				SagaName:              "Saga Namek y Freezer",
			},
			"75": {
				Episode:               "75",
				EpisodeNumber:         1, // Resets to 1 in TMDB Season 3
				SeasonNumber:          3,
				AbsoluteEpisodeNumber: 75,
				Title:                 "¡Las siete esferas reunidas!",
				SagaId:                "namek-freezer",
				SagaName:              "Saga Namek y Freezer",
			},
		},
	}

	// Simulate Season 2 folder for episode 40 (so lf.GetSeasonNumber() == 2) alongside Episode 1.
	lfEp1 := &dto.LocalFile{
		Path: "/library/Dragon Ball Z/Dragon Ball Z - 001.mkv",
		Name: "Dragon Ball Z - 001.mkv",
		Metadata: &dto.LocalFileMetadata{
			Type:         dto.LocalFileTypeMain,
			Episode:      1,
			Episodes:     []int{1},
			AniDBEpisode: "1",
		},
		ParsedData: &dto.LocalFileParsedData{
			Season:  "1",
			Episode: "001",
		},
	}
	lfEp40 := &dto.LocalFile{
		Path: "/library/Dragon Ball Z/Season 2/Dragon Ball Z - 040.mkv",
		Name: "Dragon Ball Z - 040.mkv",
		Metadata: &dto.LocalFileMetadata{
			Type:         dto.LocalFileTypeMain,
			Episode:      40,
			Episodes:     []int{40},
			AniDBEpisode: "40",
		},
		ParsedData: &dto.LocalFileParsedData{
			Season:  "2",
			Episode: "040",
		},
	}

	// Simulate LibraryEpisodes map built in NewEntry (season-relative keys + abs-* keys).
	libraryEpisodes := map[string]*models.LibraryEpisode{
		"0-1": {
			EpisodeNumber: 1,
			SeasonNumber:  0,
			Title:         "Especial de Bardock (DB)",
		},
		"1-1": {
			EpisodeNumber:  1,
			SeasonNumber:   1,
			AbsoluteNumber: 1,
			Title:          "Episodio 1 (DB)",
			SagaId:         "saiyajin",
			SagaName:       "Saga de los Saiyajin",
		},
		"2-1": {
			EpisodeNumber:  1,
			SeasonNumber:   2,
			AbsoluteNumber: 36,
			Title:          "Episodio 36 (DB)",
			SagaId:         "namek-freezer",
			SagaName:       "Saga Namek y Freezer",
		},
		"3-1": {
			EpisodeNumber:  1,
			SeasonNumber:   3,
			AbsoluteNumber: 75,
			Title:          "Episodio 75 (DB)",
			SagaId:         "namek-freezer",
			SagaName:       "Saga Namek y Freezer",
		},
	}
	libraryEpisodes["abs-1"] = libraryEpisodes["1-1"]
	libraryEpisodes["abs-36"] = libraryEpisodes["2-1"]
	libraryEpisodes["abs-75"] = libraryEpisodes["3-1"]

	entry := &Entry{
		MediaID: 12971,
		Media: &models.LibraryMedia{
			BaseModel:     models.BaseModel{ID: 1},
			TmdbID:        12971,
			Type:          "SHOW",
			Format:        "TV",
			TotalEpisodes: 291,
		},
		LocalFiles: []*dto.LocalFile{lfEp1, lfEp40},
	}

	entry.hydrateEntryEpisodeData(nil, animeMeta, &metadata_provider.ProviderImpl{}, libraryEpisodes)

	require.Len(t, entry.Episodes, 7, "expected 6 main episodes + 1 special without duplicates")

	mainByNum := make(map[int]*Episode)
	var mainNums []int
	var specials []*Episode
	for _, ep := range entry.Episodes {
		if ep.Type == LocalFileTypeSpecial {
			specials = append(specials, ep)
			continue
		}
		assert.NotContains(t, mainByNum, ep.EpisodeNumber, fmt.Sprintf("duplicate main episode number %d", ep.EpisodeNumber))
		mainByNum[ep.EpisodeNumber] = ep
		mainNums = append(mainNums, ep.EpisodeNumber)
	}

	assert.Equal(t, []int{1, 2, 3, 36, 40, 75}, mainNums)
	require.Len(t, specials, 1)
	assert.Equal(t, 1, specials[0].EpisodeNumber)
	assert.Equal(t, "Especial de Bardock (DB)", specials[0].EpisodeTitle)

	// Episode 40 in Season 2 folder must merge cleanly into canonical Episode 40 (no duplicate).
	ep40 := mainByNum[40]
	require.NotNil(t, ep40)
	assert.True(t, ep40.IsDownloaded)
	assert.Equal(t, "namek-freezer", ep40.SagaId)
	assert.Equal(t, "Saga Namek y Freezer", ep40.SagaName)

	// Padded Season 2 Ep 1 (abs 36) and Season 3 Ep 1 (abs 75) must keep their true saga & number.
	ep36 := mainByNum[36]
	require.NotNil(t, ep36)
	assert.False(t, ep36.IsDownloaded)
	assert.Equal(t, 36, ep36.AbsoluteEpisodeNumber)
	assert.Equal(t, "namek-freezer", ep36.SagaId)
	assert.Equal(t, "Episodio 36 (DB)", ep36.EpisodeTitle)

	ep75 := mainByNum[75]
	require.NotNil(t, ep75)
	assert.False(t, ep75.IsDownloaded)
	assert.Equal(t, 75, ep75.AbsoluteEpisodeNumber)
	assert.Equal(t, "namek-freezer", ep75.SagaId)
	assert.Equal(t, "Episodio 75 (DB)", ep75.EpisodeTitle)

	// Episode 1 stays unique in the first saga.
	ep1 := mainByNum[1]
	require.NotNil(t, ep1)
	assert.True(t, ep1.IsDownloaded)
	assert.Equal(t, "saiyajin", ep1.SagaId)
}
