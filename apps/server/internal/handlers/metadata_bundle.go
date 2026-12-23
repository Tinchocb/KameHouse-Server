package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"kamehouse/internal/database/models"

	"github.com/labstack/echo/v4"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	metadataBundleKind     = "metadata-bundle"
	maxMetadataBundleBytes = 32 << 20 // 32 MiB
)

// MetadataBundle exports catalog metadata independently from user history,
// local file paths, and Google Drive account secrets.
type MetadataBundle struct {
	SchemaVersion         int                        `json:"schemaVersion"`
	Kind                  string                     `json:"kind"`
	ExportedAt            time.Time                  `json:"exportedAt"`
	Settings              *MetadataBundleSettings    `json:"settings,omitempty"`
	Media                 []MetadataBundleMedia      `json:"media"`
	Seasons               []MetadataBundleSeason     `json:"seasons"`
	Episodes              []MetadataBundleEpisode    `json:"episodes"`
	MetadataCache         []MetadataBundleCacheEntry `json:"metadataCache"`
	SkipTimes             []MetadataBundleSkipTime   `json:"skipTimes"`
	Fillers               []MetadataBundleFiller     `json:"fillers"`
	ChronologyMomentTimes map[string]int             `json:"chronologyMomentTimes"`
}

type MetadataBundleSettings struct {
	ScannerProvider string `json:"scannerProvider,omitempty"`
	TmdbLanguage    string `json:"tmdbLanguage,omitempty"`
	TmdbApiKey      string `json:"tmdbApiKey,omitempty"`
}

type MetadataBundleMedia struct {
	Type              string          `json:"type"`
	Format            string          `json:"format"`
	Status            string          `json:"status"`
	MetadataStatus    string          `json:"metadataStatus"`
	TitleOriginal     string          `json:"titleOriginal"`
	TitleRomaji       string          `json:"titleRomaji"`
	TitleEnglish      string          `json:"titleEnglish"`
	TitleSpanish      string          `json:"titleSpanish"`
	Synonyms          json.RawMessage `json:"synonyms,omitempty"`
	Description       string          `json:"description"`
	PosterImage       string          `json:"posterImage"`
	BannerImage       string          `json:"bannerImage"`
	TmdbID            int             `json:"tmdbId"`
	AnidbId           int             `json:"anidbId"`
	MyanimelistId     int             `json:"myanimelistId"`
	SeasonNumber      int             `json:"seasonNumber"`
	StartDate         time.Time       `json:"startDate"`
	EndDate           time.Time       `json:"endDate"`
	Year              int             `json:"year"`
	Score             float64         `json:"score"`
	Rating            float64         `json:"rating"`
	IsNsfw            bool            `json:"isNsfw"`
	Genres            json.RawMessage `json:"genres,omitempty"`
	Tags              json.RawMessage `json:"tags,omitempty"`
	DominantVibe      string          `json:"dominantVibe"`
	SuggestedSwimlane string          `json:"suggestedSwimlane"`
	TotalEpisodes     int             `json:"totalEpisodes"`
	Runtime           int             `json:"runtime"`
	AudioTracks       json.RawMessage `json:"audioTracks,omitempty"`
	SubtitleTracks    json.RawMessage `json:"subtitleTracks,omitempty"`
	LogoImage         string          `json:"logoImage"`
	ThumbImage        string          `json:"thumbImage"`
	ClearArtImage     string          `json:"clearArtImage"`
}

type MetadataBundleSeason struct {
	MediaTmdbID  int    `json:"mediaTmdbId"`
	MediaType    string `json:"mediaType"`
	SeasonNumber int    `json:"seasonNumber"`
	Title        string `json:"title"`
	Description  string `json:"description"`
	Image        string `json:"image"`
}

type MetadataBundleEpisode struct {
	MediaTmdbID       int             `json:"mediaTmdbId"`
	MediaType         string          `json:"mediaType"`
	SeasonNumber      int             `json:"seasonNumber"`
	EpisodeNumber     int             `json:"episodeNumber"`
	AbsoluteNumber    int             `json:"absoluteNumber"`
	Type              string          `json:"type"`
	Title             string          `json:"title"`
	Description       string          `json:"description"`
	Image             string          `json:"image"`
	AirDate           time.Time       `json:"airDate"`
	RuntimeMinutes    int             `json:"runtimeMinutes"`
	SagaName          string          `json:"sagaName"`
	SagaId            string          `json:"sagaId"`
	Tags              json.RawMessage `json:"tags,omitempty"`
	DominantVibe      string          `json:"dominantVibe"`
	SuggestedSwimlane string          `json:"suggestedSwimlane"`
	AudioTracks       json.RawMessage `json:"audioTracks,omitempty"`
	SubtitleTracks    json.RawMessage `json:"subtitleTracks,omitempty"`
}

type MetadataBundleCacheEntry struct {
	Provider  string          `json:"provider"`
	Key       string          `json:"key"`
	Value     json.RawMessage `json:"value"`
	ExpiresAt time.Time       `json:"expiresAt"`
}

type MetadataBundleSkipTime struct {
	MediaID       int     `json:"mediaId"`
	EpisodeNumber int     `json:"episodeNumber"`
	OpStart       float64 `json:"opStart"`
	OpEnd         float64 `json:"opEnd"`
	EdOffset      float64 `json:"edOffset"`
	EdEnd         float64 `json:"edEnd"`
	RecapStart    float64 `json:"recapStart"`
	RecapEnd      float64 `json:"recapEnd"`
	PreviewStart  float64 `json:"previewStart"`
	PreviewEnd    float64 `json:"previewEnd"`
	Source        string  `json:"source"`
	Confidence    float64 `json:"confidence"`
}

type MetadataBundleFiller struct {
	MediaID       int             `json:"mediaId"`
	Provider      string          `json:"provider"`
	Slug          string          `json:"slug"`
	Data          json.RawMessage `json:"data"`
	LastFetchedAt time.Time       `json:"lastFetchedAt"`
}

// MetadataImportResult summarizes the records imported from a MetadataBundle.
type MetadataImportResult struct {
	Media                 int  `json:"media"`
	Seasons               int  `json:"seasons"`
	Episodes              int  `json:"episodes"`
	CacheEntries          int  `json:"cacheEntries"`
	SkipTimes             int  `json:"skipTimes"`
	Fillers               int  `json:"fillers"`
	ChronologyMomentTimes int  `json:"chronologyMomentTimes"`
	SettingsUpdated       bool `json:"settingsUpdated"`
}

type mediaNaturalKey struct {
	TmdbID int
	Type   string
}

func validRawJSONOrNil(raw []byte) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || !json.Valid(trimmed) {
		return nil
	}
	return json.RawMessage(slices.Clone(trimmed))
}

func isAllowedMetadataProvider(provider string) bool {
	return slices.Contains(providerMetadataNamespaces, provider)
}

// HandleExportMetadataBundle exports library metadata into a standalone .kamehouse bundle.
//
//	@summary exports library metadata into a standalone .kamehouse bundle.
//	@route /api/v1/metadata/export [GET]
//	@returns file
func (h *Handler) HandleExportMetadataBundle(c echo.Context) error {
	ctx := c.Request().Context()
	gormDB := h.App.Database.Gorm().WithContext(ctx)

	var mediaRows []models.LibraryMedia
	if err := gormDB.Order("id ASC").Find(&mediaRows).Error; err != nil {
		return h.RespondWithError(c, err)
	}

	parentByID := make(map[uint]mediaNaturalKey, len(mediaRows))
	mediaOut := make([]MetadataBundleMedia, 0, len(mediaRows))
	for _, m := range mediaRows {
		parentByID[m.ID] = mediaNaturalKey{TmdbID: m.TmdbID, Type: m.Type}
		mediaOut = append(mediaOut, MetadataBundleMedia{
			Type:              m.Type,
			Format:            m.Format,
			Status:            m.Status,
			MetadataStatus:    m.MetadataStatus,
			TitleOriginal:     m.TitleOriginal,
			TitleRomaji:       m.TitleRomaji,
			TitleEnglish:      m.TitleEnglish,
			TitleSpanish:      m.TitleSpanish,
			Synonyms:          validRawJSONOrNil(m.Synonyms),
			Description:       m.Description,
			PosterImage:       m.PosterImage,
			BannerImage:       m.BannerImage,
			TmdbID:            m.TmdbID,
			AnidbId:           m.AnidbId,
			MyanimelistId:     m.MyanimelistId,
			SeasonNumber:      m.SeasonNumber,
			StartDate:         m.StartDate,
			EndDate:           m.EndDate,
			Year:              m.Year,
			Score:             m.Score,
			Rating:            m.Rating,
			IsNsfw:            m.IsNsfw,
			Genres:            validRawJSONOrNil(m.Genres),
			Tags:              validRawJSONOrNil(m.Tags),
			DominantVibe:      m.DominantVibe,
			SuggestedSwimlane: m.SuggestedSwimlane,
			TotalEpisodes:     m.TotalEpisodes,
			Runtime:           m.Runtime,
			AudioTracks:       validRawJSONOrNil(m.AudioTracks),
			SubtitleTracks:    validRawJSONOrNil(m.SubtitleTracks),
			LogoImage:         m.LogoImage,
			ThumbImage:        m.ThumbImage,
			ClearArtImage:     m.ClearArtImage,
		})
	}

	var seasonRows []models.LibrarySeason
	if err := gormDB.Order("library_media_id ASC, season_number ASC").Find(&seasonRows).Error; err != nil {
		return h.RespondWithError(c, err)
	}
	seasonsOut := make([]MetadataBundleSeason, 0, len(seasonRows))
	for _, s := range seasonRows {
		parent, ok := parentByID[s.LibraryMediaID]
		if !ok {
			continue
		}
		seasonsOut = append(seasonsOut, MetadataBundleSeason{
			MediaTmdbID:  parent.TmdbID,
			MediaType:    parent.Type,
			SeasonNumber: s.SeasonNumber,
			Title:        s.Title,
			Description:  s.Description,
			Image:        s.Image,
		})
	}

	var episodeRows []models.LibraryEpisode
	if err := gormDB.Order("library_media_id ASC, season_number ASC, episode_number ASC").Find(&episodeRows).Error; err != nil {
		return h.RespondWithError(c, err)
	}
	episodesOut := make([]MetadataBundleEpisode, 0, len(episodeRows))
	for _, ep := range episodeRows {
		parent, ok := parentByID[ep.LibraryMediaID]
		if !ok {
			continue
		}
		episodesOut = append(episodesOut, MetadataBundleEpisode{
			MediaTmdbID:       parent.TmdbID,
			MediaType:         parent.Type,
			SeasonNumber:      ep.SeasonNumber,
			EpisodeNumber:     ep.EpisodeNumber,
			AbsoluteNumber:    ep.AbsoluteNumber,
			Type:              ep.Type,
			Title:             ep.Title,
			Description:       ep.Description,
			Image:             ep.Image,
			AirDate:           ep.AirDate,
			RuntimeMinutes:    ep.RuntimeMinutes,
			SagaName:          ep.SagaName,
			SagaId:            ep.SagaId,
			Tags:              validRawJSONOrNil(ep.Tags),
			DominantVibe:      ep.DominantVibe,
			SuggestedSwimlane: ep.SuggestedSwimlane,
			AudioTracks:       validRawJSONOrNil(ep.AudioTracks),
			SubtitleTracks:    validRawJSONOrNil(ep.SubtitleTracks),
		})
	}

	var cacheRows []models.MetadataCache
	if err := gormDB.Where("provider IN ?", providerMetadataNamespaces).Order("provider ASC, key ASC").Find(&cacheRows).Error; err != nil {
		return h.RespondWithError(c, err)
	}
	now := time.Now()
	cacheOut := make([]MetadataBundleCacheEntry, 0, len(cacheRows))
	for _, entry := range cacheRows {
		if !entry.ExpiresAt.IsZero() && entry.ExpiresAt.Before(now) {
			continue
		}
		val := validRawJSONOrNil(entry.Value)
		if val == nil {
			continue
		}
		cacheOut = append(cacheOut, MetadataBundleCacheEntry{
			Provider:  entry.Provider,
			Key:       entry.Key,
			Value:     val,
			ExpiresAt: entry.ExpiresAt,
		})
	}

	var skipRows []models.EpisodeSkipTime
	if err := gormDB.Order("media_id ASC, episode_number ASC").Find(&skipRows).Error; err != nil {
		return h.RespondWithError(c, err)
	}
	skipsOut := make([]MetadataBundleSkipTime, 0, len(skipRows))
	for _, sk := range skipRows {
		skipsOut = append(skipsOut, MetadataBundleSkipTime{
			MediaID:       sk.MediaID,
			EpisodeNumber: sk.EpisodeNumber,
			OpStart:       sk.OpStart,
			OpEnd:         sk.OpEnd,
			EdOffset:      sk.EdOffset,
			EdEnd:         sk.EdEnd,
			RecapStart:    sk.RecapStart,
			RecapEnd:      sk.RecapEnd,
			PreviewStart:  sk.PreviewStart,
			PreviewEnd:    sk.PreviewEnd,
			Source:        sk.Source,
			Confidence:    sk.Confidence,
		})
	}

	var fillerRows []models.MediaFiller
	if err := gormDB.Order("media_id ASC, provider ASC").Find(&fillerRows).Error; err != nil {
		return h.RespondWithError(c, err)
	}
	fillersOut := make([]MetadataBundleFiller, 0, len(fillerRows))
	for _, f := range fillerRows {
		data := validRawJSONOrNil(f.Data)
		if data == nil {
			continue
		}
		fillersOut = append(fillersOut, MetadataBundleFiller{
			MediaID:       f.MediaID,
			Provider:      f.Provider,
			Slug:          f.Slug,
			Data:          data,
			LastFetchedAt: f.LastFetchedAt,
		})
	}

	moments, err := h.App.Database.GetChronologyMomentTimes()
	if err != nil {
		return h.RespondWithError(c, err)
	}

	var bundleSettings *MetadataBundleSettings
	if settings, err := h.App.Database.GetSettings(); err == nil && settings != nil {
		ms := &MetadataBundleSettings{
			ScannerProvider: settings.Library.ScannerProvider,
			TmdbLanguage:    settings.Library.TmdbLanguage,
		}
		if c.QueryParam("includeTmdbKey") == "true" && strings.TrimSpace(settings.Library.TmdbApiKey) != "" {
			ms.TmdbApiKey = settings.Library.TmdbApiKey
		}
		bundleSettings = ms
	}

	bundle := MetadataBundle{
		SchemaVersion:         shareBundleSchemaVersion,
		Kind:                  metadataBundleKind,
		ExportedAt:            time.Now().UTC(),
		Settings:              bundleSettings,
		Media:                 mediaOut,
		Seasons:               seasonsOut,
		Episodes:              episodesOut,
		MetadataCache:         cacheOut,
		SkipTimes:             skipsOut,
		Fillers:               fillersOut,
		ChronologyMomentTimes: moments,
	}

	payload, err := json.MarshalIndent(bundle, "", "  ")
	if err != nil {
		return h.RespondWithError(c, err)
	}

	res := c.Response()
	res.Header().Set("Content-Type", "application/json; charset=utf-8")
	res.Header().Set("Content-Disposition", `attachment; filename="kamehouse-metadatos.kamehouse"`)
	res.Header().Set("Cache-Control", "no-store")
	return c.Blob(http.StatusOK, "application/json; charset=utf-8", payload)
}

// HandleImportMetadataBundle imports a standalone .kamehouse metadata bundle into the database.
//
//	@summary imports a standalone .kamehouse metadata bundle into the database.
//	@route /api/v1/metadata/import [POST]
//	@returns handlers.MetadataImportResult
func (h *Handler) HandleImportMetadataBundle(c echo.Context) error {
	raw, err := io.ReadAll(http.MaxBytesReader(c.Response().Writer, c.Request().Body, maxMetadataBundleBytes))
	if err != nil {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("No se pudo leer el archivo de metadatos"))
	}

	var bundle MetadataBundle
	if err := json.Unmarshal(raw, &bundle); err != nil {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("El archivo de metadatos no tiene un formato JSON válido"))
	}

	if bundle.SchemaVersion != shareBundleSchemaVersion || bundle.Kind != metadataBundleKind {
		return h.RespondWithCodeError(c, http.StatusBadRequest, errors.New("Este archivo no es un paquete de metadatos válido"))
	}

	ctx := c.Request().Context()
	now := time.Now()
	var result MetadataImportResult

	err = h.App.Database.Gorm().WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if len(bundle.Media) > 0 {
			mediaModels := make([]*models.LibraryMedia, 0, len(bundle.Media))
			for _, m := range bundle.Media {
				mediaModels = append(mediaModels, &models.LibraryMedia{
					Type:              m.Type,
					Format:            m.Format,
					Status:            m.Status,
					MetadataStatus:    m.MetadataStatus,
					TitleOriginal:     m.TitleOriginal,
					TitleRomaji:       m.TitleRomaji,
					TitleEnglish:      m.TitleEnglish,
					TitleSpanish:      m.TitleSpanish,
					Synonyms:          validRawJSONOrNil(m.Synonyms),
					Description:       m.Description,
					PosterImage:       m.PosterImage,
					BannerImage:       m.BannerImage,
					TmdbID:            m.TmdbID,
					AnidbId:           m.AnidbId,
					MyanimelistId:     m.MyanimelistId,
					SeasonNumber:      m.SeasonNumber,
					StartDate:         m.StartDate,
					EndDate:           m.EndDate,
					Year:              m.Year,
					Score:             m.Score,
					Rating:            m.Rating,
					IsNsfw:            m.IsNsfw,
					Genres:            validRawJSONOrNil(m.Genres),
					Tags:              validRawJSONOrNil(m.Tags),
					DominantVibe:      m.DominantVibe,
					SuggestedSwimlane: m.SuggestedSwimlane,
					TotalEpisodes:     m.TotalEpisodes,
					Runtime:           m.Runtime,
					AudioTracks:       validRawJSONOrNil(m.AudioTracks),
					SubtitleTracks:    validRawJSONOrNil(m.SubtitleTracks),
					LogoImage:         m.LogoImage,
					ThumbImage:        m.ThumbImage,
					ClearArtImage:     m.ClearArtImage,
				})
			}
			if err := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "tmdb_id"}, {Name: "type"}},
				DoUpdates: clause.AssignmentColumns([]string{
					"format", "status", "metadata_status",
					"title_original", "title_romaji", "title_english", "title_spanish", "synonyms",
					"description", "poster_image", "banner_image",
					"anidb_id", "myanimelist_id", "season_number", "start_date", "end_date", "year",
					"score", "rating", "is_nsfw", "genres", "tags", "dominant_vibe", "suggested_swimlane",
					"total_episodes", "runtime", "audio_tracks", "subtitle_tracks",
					"logo_image", "thumb_image", "clear_art_image", "updated_at",
				}),
			}).CreateInBatches(mediaModels, 50).Error; err != nil {
				return err
			}
			result.Media = len(mediaModels)
		}

		// Map natural keys (tmdbId, type) -> local LibraryMedia.ID in the destination DB.
		var idRows []struct {
			ID     uint
			TmdbID int
			Type   string
		}
		if err := tx.Model(&models.LibraryMedia{}).Select("id", "tmdb_id", "type").Find(&idRows).Error; err != nil {
			return err
		}
		idByKey := make(map[mediaNaturalKey]uint, len(idRows))
		for _, r := range idRows {
			idByKey[mediaNaturalKey{TmdbID: r.TmdbID, Type: r.Type}] = r.ID
		}

		if len(bundle.Seasons) > 0 {
			seasonModels := make([]*models.LibrarySeason, 0, len(bundle.Seasons))
			for _, s := range bundle.Seasons {
				parentID, ok := idByKey[mediaNaturalKey{TmdbID: s.MediaTmdbID, Type: s.MediaType}]
				if !ok {
					continue
				}
				seasonModels = append(seasonModels, &models.LibrarySeason{
					LibraryMediaID: parentID,
					SeasonNumber:   s.SeasonNumber,
					Title:          s.Title,
					Description:    s.Description,
					Image:          s.Image,
				})
			}
			if len(seasonModels) > 0 {
				if err := tx.Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "library_media_id"}, {Name: "season_number"}},
					DoUpdates: clause.AssignmentColumns([]string{"title", "description", "image", "updated_at"}),
				}).CreateInBatches(seasonModels, 50).Error; err != nil {
					return err
				}
				result.Seasons = len(seasonModels)
			}
		}

		if len(bundle.Episodes) > 0 {
			epModels := make([]*models.LibraryEpisode, 0, len(bundle.Episodes))
			for _, ep := range bundle.Episodes {
				parentID, ok := idByKey[mediaNaturalKey{TmdbID: ep.MediaTmdbID, Type: ep.MediaType}]
				if !ok {
					continue
				}
				epModels = append(epModels, &models.LibraryEpisode{
					LibraryMediaID:    parentID,
					SeasonNumber:      ep.SeasonNumber,
					EpisodeNumber:     ep.EpisodeNumber,
					AbsoluteNumber:    ep.AbsoluteNumber,
					Type:              ep.Type,
					Title:             ep.Title,
					Description:       ep.Description,
					Image:             ep.Image,
					AirDate:           ep.AirDate,
					RuntimeMinutes:    ep.RuntimeMinutes,
					SagaName:          ep.SagaName,
					SagaId:            ep.SagaId,
					Tags:              validRawJSONOrNil(ep.Tags),
					DominantVibe:      ep.DominantVibe,
					SuggestedSwimlane: ep.SuggestedSwimlane,
					AudioTracks:       validRawJSONOrNil(ep.AudioTracks),
					SubtitleTracks:    validRawJSONOrNil(ep.SubtitleTracks),
				})
			}
			if len(epModels) > 0 {
				if err := tx.Clauses(clause.OnConflict{
					Columns: []clause.Column{
						{Name: "library_media_id"},
						{Name: "episode_number"},
						{Name: "season_number"},
					},
					DoUpdates: clause.AssignmentColumns([]string{
						"absolute_number", "type", "title", "description", "image",
						"air_date", "runtime_minutes", "saga_name", "saga_id",
						"tags", "dominant_vibe", "suggested_swimlane",
						"audio_tracks", "subtitle_tracks", "updated_at",
					}),
				}).CreateInBatches(epModels, 50).Error; err != nil {
					return err
				}
				result.Episodes = len(epModels)
			}
		}

		if len(bundle.MetadataCache) > 0 {
			cacheModels := make([]*models.MetadataCache, 0, len(bundle.MetadataCache))
			for _, entry := range bundle.MetadataCache {
				if !isAllowedMetadataProvider(entry.Provider) || strings.TrimSpace(entry.Key) == "" {
					continue
				}
				if !entry.ExpiresAt.IsZero() && entry.ExpiresAt.Before(now) {
					continue
				}
				val := validRawJSONOrNil(entry.Value)
				if val == nil {
					continue
				}
				cacheModels = append(cacheModels, &models.MetadataCache{
					Provider:  entry.Provider,
					Key:       entry.Key,
					Value:     val,
					ExpiresAt: entry.ExpiresAt,
				})
			}
			if len(cacheModels) > 0 {
				if err := tx.Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "provider"}, {Name: "key"}},
					DoUpdates: clause.AssignmentColumns([]string{"value", "expires_at", "updated_at"}),
				}).CreateInBatches(cacheModels, 50).Error; err != nil {
					return err
				}
				result.CacheEntries = len(cacheModels)
			}
		}

		if len(bundle.SkipTimes) > 0 {
			skipModels := make([]*models.EpisodeSkipTime, 0, len(bundle.SkipTimes))
			for _, sk := range bundle.SkipTimes {
				skipModels = append(skipModels, &models.EpisodeSkipTime{
					MediaID:       sk.MediaID,
					EpisodeNumber: sk.EpisodeNumber,
					OpStart:       sk.OpStart,
					OpEnd:         sk.OpEnd,
					EdOffset:      sk.EdOffset,
					EdEnd:         sk.EdEnd,
					RecapStart:    sk.RecapStart,
					RecapEnd:      sk.RecapEnd,
					PreviewStart:  sk.PreviewStart,
					PreviewEnd:    sk.PreviewEnd,
					Source:        sk.Source,
					Confidence:    sk.Confidence,
				})
			}
			if err := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "media_id"}, {Name: "episode_number"}},
				DoUpdates: clause.AssignmentColumns([]string{
					"op_start", "op_end", "ed_offset", "ed_end",
					"recap_start", "recap_end", "preview_start", "preview_end",
					"source", "confidence", "updated_at",
				}),
			}).CreateInBatches(skipModels, 50).Error; err != nil {
				return err
			}
			result.SkipTimes = len(skipModels)
		}

		for _, f := range bundle.Fillers {
			data := validRawJSONOrNil(f.Data)
			if f.MediaID == 0 || strings.TrimSpace(f.Provider) == "" || data == nil {
				continue
			}
			if err := tx.Where("media_id = ? AND provider = ?", f.MediaID, f.Provider).Delete(&models.MediaFiller{}).Error; err != nil {
				return err
			}
			if err := tx.Create(&models.MediaFiller{
				MediaID:       f.MediaID,
				Provider:      f.Provider,
				Slug:          f.Slug,
				Data:          data,
				LastFetchedAt: f.LastFetchedAt,
			}).Error; err != nil {
				return err
			}
			result.Fillers++
		}

		if len(bundle.ChronologyMomentTimes) > 0 {
			momentModels := make([]*models.ChronologyMomentTime, 0, len(bundle.ChronologyMomentTimes))
			for k, sec := range bundle.ChronologyMomentTimes {
				if strings.TrimSpace(k) == "" || sec < 0 {
					continue
				}
				momentModels = append(momentModels, &models.ChronologyMomentTime{
					MomentKey: k,
					Seconds:   sec,
				})
			}
			if len(momentModels) > 0 {
				if err := tx.Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "moment_key"}},
					DoUpdates: clause.AssignmentColumns([]string{"seconds", "updated_at"}),
				}).CreateInBatches(momentModels, 50).Error; err != nil {
					return err
				}
				result.ChronologyMomentTimes = len(momentModels)
			}
		}

		return nil
	})
	if err != nil {
		return h.RespondWithError(c, err)
	}

	var savedSettings *models.Settings
	if bundle.Settings != nil {
		prev, err := h.App.Database.GetStoredSettings()
		if err != nil {
			return h.RespondWithError(c, err)
		}
		updated := *prev
		changed := false
		if sp := strings.TrimSpace(bundle.Settings.ScannerProvider); sp != "" {
			updated.Library.ScannerProvider = sp
			changed = true
		}
		if lang := strings.TrimSpace(bundle.Settings.TmdbLanguage); lang != "" {
			updated.Library.TmdbLanguage = lang
			changed = true
		}
		if key := strings.TrimSpace(bundle.Settings.TmdbApiKey); key != "" && !models.IsMaskedSecret(key) {
			updated.Library.TmdbApiKey = key
			changed = true
		}
		if changed {
			updated.ID = 1
			updated.UpdatedAt = time.Now()
			saved, err := h.App.Database.UpsertSettings(&updated)
			if err != nil {
				return h.RespondWithError(c, err)
			}
			savedSettings = saved
			result.SettingsUpdated = true
			if h.App.ContinuityManager != nil {
				h.App.InitOrRefreshModules()
			}
		}
	}

	h.App.Database.InvalidateMetadataCaches()
	ClearAnimeEntryCache()
	ClearLibraryCollectionCache()
	skipTimesCache.Clear()
	if h.App.Metadata.Provider != nil {
		h.App.Metadata.Provider.ClearCache()
	}

	if h.App.WSEventManager != nil {
		if savedSettings != nil {
			h.App.WSEventManager.SendEvent("settings", savedSettings.Redacted())
		}
		h.App.WSEventManager.SendEvent("library_updated", map[string]interface{}{
			"source": "metadata_bundle",
			"media":  result.Media,
		})
	}

	return h.RespondWithData(c, result)
}
