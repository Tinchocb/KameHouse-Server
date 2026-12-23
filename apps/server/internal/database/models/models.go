package models

import (
	"database/sql/driver"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

type BaseModel struct {
	ID        uint      `gorm:"primarykey" json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type WatchHistory struct {
	BaseModel
	AccountID     uint    `gorm:"column:account_id;uniqueIndex:idx_media_episode" json:"accountId"`
	MediaID       int     `gorm:"column:media_id;uniqueIndex:idx_media_episode" json:"mediaId"`
	EpisodeNumber int     `gorm:"column:episode_number;uniqueIndex:idx_media_episode" json:"episodeNumber"`
	CurrentTime   float64 `gorm:"column:current_time" json:"currentTime"`
	Duration      float64 `gorm:"column:duration" json:"duration"`
}

type LocalFiles struct {
	BaseModel
	Value []byte `gorm:"column:value" json:"value"`
}

type ShelvedLocalFiles struct {
	BaseModel
	Value []byte `gorm:"column:value" json:"value"`
}

type Settings struct {
	BaseModel
	Library       LibrarySettings      `json:"library" gorm:"embedded;embeddedPrefix:library_"`
	MediaPlayer   MediaPlayerSettings  `json:"mediaPlayer" gorm:"embedded;embeddedPrefix:media_player_"`
	Notifications NotificationSettings `json:"notifications" gorm:"embedded;embeddedPrefix:notifications_"`
	Platform      PlatformSettings     `json:"platform" gorm:"embedded;embeddedPrefix:platform_"`
	GoogleDrive   GoogleDriveSettings  `json:"googleDrive" gorm:"embedded;embeddedPrefix:gdrive_"`
	// SetupPending: el asistente de primer arranque aún no se ha completado. La fila
	// que crea GetStoredSettings nace en true y HandleGettingStarted la baja a false.
	// Las filas que ya existían migran con DEFAULT false, así que no piden el asistente.
	// json:"-": el cliente no puede cambiarlo; /status lo expone como setupRequired.
	SetupPending bool `json:"-" gorm:"column:setup_pending;default:false"`
	// Separate tables
	Mediastream *MediastreamSettings `json:"mediastream" gorm:"-"`
	Theme       *Theme               `json:"theme" gorm:"-"`
	Updated     bool                 `gorm:"-" json:"updated"`
}

type LibrarySettings struct {
	SeriesPaths           LibraryPaths `gorm:"column:series_paths;type:text" json:"seriesPaths"`
	MoviePaths            LibraryPaths `gorm:"column:movie_paths;type:text" json:"moviePaths"`
	RefreshLibraryOnStart bool         `gorm:"column:refresh_library_on_start" json:"refreshLibraryOnStart"`
	AutoPlayNextEpisode   bool         `gorm:"column:auto_play_next_episode" json:"autoPlayNextEpisode"`
	// AutoDetectSkipTimes habilita el scan oportunista de OP/ED en segundo plano
	// cuando se abre un episodio sin marcas. El botón manual de detección funciona
	// siempre, independientemente de este flag.
	AutoDetectSkipTimes      bool    `gorm:"column:auto_detect_skip_times" json:"autoDetectSkipTimes"`
	EnableWatchContinuity    bool    `gorm:"column:enable_watch_continuity" json:"enableWatchContinuity"`
	ScannerMatchingThreshold float64 `gorm:"column:scanner_matching_threshold" json:"scannerMatchingThreshold"`
	TmdbApiKey               string  `gorm:"column:tmdb_api_key" json:"tmdbApiKey"`
	TmdbLanguage             string  `gorm:"column:tmdb_language" json:"tmdbLanguage"`
	ScannerStrictStructure   bool    `gorm:"column:scanner_strict_structure" json:"scannerStrictStructure"`
	ScannerProvider          string  `gorm:"column:scanner_provider" json:"scannerProvider"`
	DisableLocalScanning     bool    `gorm:"column:disable_local_scanning" json:"disableLocalScanning"`
	// DisableCloudSource pausa Google Drive como origen sin desconectar la cuenta:
	// los archivos gdrive:// se ocultan de la biblioteca y vuelven al reactivar.
	DisableCloudSource bool      `gorm:"column:disable_cloud_source" json:"disableCloudSource"`
	LastScanAt         time.Time `gorm:"column:last_scan_at" json:"lastScanAt"`
	AutoScan           bool      `gorm:"column:auto_scan" json:"autoScan"`
	UnifiedScan        bool      `gorm:"column:unified_scan" json:"unifiedScan"`
	// Preferencias de reproducción (antes solo-localStorage, ahora persistidas).
	PreferredAudioProfile          string `gorm:"column:preferred_audio_profile;default:latino" json:"preferredAudioProfile"`
	AutoSkipIntro                  bool   `gorm:"column:auto_skip_intro" json:"autoSkipIntro"`
	AutoSkipOutro                  bool   `gorm:"column:auto_skip_outro" json:"autoSkipOutro"`
	AutoDisableSubtitlesWhenDubbed bool      `gorm:"column:auto_disable_subtitles_when_dubbed;default:true" json:"autoDisableSubtitlesWhenDubbed"`
	MarathonMode                   bool      `gorm:"column:marathon_mode" json:"marathonMode"`
	TvMode                         bool      `gorm:"column:tv_mode" json:"tvMode"`
	AspectRatioBySeries            StringMap `gorm:"column:aspect_ratio_by_series;type:text" json:"aspectRatioBySeries,omitempty"`
}

func (s *LibrarySettings) GetAllPaths() []string {
	var paths []string
	for _, p := range s.SeriesPaths {
		if p != "" && p != "." {
			paths = append(paths, p)
		}
	}
	for _, p := range s.MoviePaths {
		if p != "" && p != "." {
			paths = append(paths, p)
		}
	}
	return paths
}

type LibraryPaths []string

func (o *LibraryPaths) Scan(src interface{}) error {
	values, err := scanCommaSeparated(src)
	if err == nil {
		*o = values
	}
	return err
}

func (o LibraryPaths) Value() (driver.Value, error) { return joinCommaSeparated(o) }

type StringSlice []string

func (o *StringSlice) Scan(src interface{}) error {
	values, err := scanCommaSeparated(src)
	if err == nil {
		*o = values
	}
	return err
}

func (o StringSlice) Value() (driver.Value, error) { return joinCommaSeparated(o) }

type StringMap map[string]string

func (m *StringMap) Scan(src interface{}) error {
	if src == nil {
		*m = nil
		return nil
	}
	var raw []byte
	switch v := src.(type) {
	case string:
		raw = []byte(v)
	case []byte:
		raw = v
	default:
		return errors.New("src value cannot cast to string or []byte")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		*m = nil
		return nil
	}
	parsed := make(map[string]string)
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return err
	}
	*m = parsed
	return nil
}

func (m StringMap) Value() (driver.Value, error) {
	if len(m) == 0 {
		return nil, nil
	}
	b, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	return string(b), nil
}

func scanCommaSeparated(src interface{}) ([]string, error) {
	if src == nil {
		return []string{}, nil
	}
	str, ok := src.(string)
	if !ok {
		b, ok := src.([]byte)
		if !ok {
			return nil, errors.New("src value cannot cast to string")
		}
		str = string(b)
	}
	if str == "" {
		return []string{}, nil
	}
	return strings.Split(str, ","), nil
}

func joinCommaSeparated(values []string) (driver.Value, error) {
	if len(values) == 0 {
		return nil, nil
	}
	return strings.Join(values, ","), nil
}

type BgMusicTrack struct {
	Name string `json:"name"`
	File string `json:"file"`
}

type BgMusicTrackSlice []BgMusicTrack

func (o *BgMusicTrackSlice) Scan(src interface{}) error {
	if src == nil {
		*o = []BgMusicTrack{}
		return nil
	}
	str, ok := src.(string)
	if !ok {
		b, ok := src.([]byte)
		if !ok {
			return errors.New("src value cannot cast to string")
		}
		str = string(b)
	}
	if str == "" {
		*o = []BgMusicTrack{}
		return nil
	}
	return json.Unmarshal([]byte(str), o)
}

func (o BgMusicTrackSlice) Value() (driver.Value, error) {
	if len(o) == 0 {
		return "[]", nil
	}
	b, err := json.Marshal(o)
	if err != nil {
		return nil, err
	}
	return string(b), nil
}

type MediaPlayerSettings struct {
}

type NotificationSettings struct {
	DisableNotifications            bool `gorm:"column:disable_notifications" json:"disableNotifications"`
	DisableAutoScannerNotifications bool `gorm:"column:disable_auto_scanner_notifications" json:"disableAutoScannerNotifications"`
}

// Notification is a persisted in-app notification (scan completed, transcode
// fallback, system events). Created by the notifier module and surfaced in the
// web client's notification center.
type Notification struct {
	BaseModel
	Type    string `gorm:"column:type" json:"type"` // "scanner" | "mediastream" | "system"
	Title   string `gorm:"column:title" json:"title"`
	Message string `gorm:"column:message" json:"message"`
	Read    bool   `gorm:"column:read" json:"read"`
}

type PlatformSettings struct {
	HideAudienceScore bool `gorm:"column:hide_audience_score" json:"hideAudienceScore"`
}

type Theme struct {
	BaseModel
	EnableColorSettings bool   `gorm:"column:enable_color_settings" json:"enableColorSettings"`
	BackgroundColor     string `gorm:"column:background_color" json:"backgroundColor"`
	AccentColor         string `gorm:"column:accent_color" json:"accentColor"`
	ThemeEra            string `gorm:"column:theme_era" json:"themeEra"`
	ThemeMode           string `gorm:"column:theme_mode" json:"themeMode"` // "classic" | "advanced" | "era" | "" (legacy, derivado en el cliente)
	EnableLiquidGlass   bool   `gorm:"column:enable_liquid_glass" json:"themeEnableLiquidGlass"`

	// ── Diseño y Comportamiento ──────────────────────────────────────────
	SmallerEpisodeCarouselSize bool `gorm:"column:smaller_episode_carousel_size" json:"themeSmallerEpisodeCarouselSize"`
	ExpandSidebarOnHover       bool `gorm:"column:expand_sidebar_on_hover" json:"themeExpandSidebarOnHover"`
	DisableSidebarTransparency bool `gorm:"column:disable_sidebar_transparency" json:"themeDisableSidebarTransparency"`
	EnableBlurringEffects      bool `gorm:"column:enable_blurring_effects" json:"themeEnableBlurringEffects"`
	EnableSidebarGradient      bool `gorm:"column:enable_sidebar_gradient" json:"themeEnableSidebarGradient"`
	DisableCarouselAutoScroll  bool `gorm:"column:disable_carousel_auto_scroll" json:"themeDisableCarouselAutoScroll"`
	EnableCinematicGrain       bool `gorm:"column:enable_cinematic_grain" json:"themeEnableCinematicGrain"`

	// ── Pantalla de Biblioteca ───────────────────────────────────────────
	LibraryScreenBannerType              string `gorm:"column:library_screen_banner_type;default:dynamic" json:"themeLibraryScreenBannerType"`
	LibraryScreenCustomBannerImage       string `gorm:"column:library_screen_custom_banner_image" json:"themeLibraryScreenCustomBannerImage"`
	LibraryScreenCustomBannerPosition    string `gorm:"column:library_screen_custom_banner_position;default:50% 50%" json:"themeLibraryScreenCustomBannerPosition"`
	LibraryScreenCustomBannerOpacity     int    `gorm:"column:library_screen_custom_banner_opacity;default:10" json:"themeLibraryScreenCustomBannerOpacity"`
	LibraryScreenCustomBackgroundImage   string `gorm:"column:library_screen_custom_background_image" json:"themeLibraryScreenCustomBackgroundImage"`
	LibraryScreenCustomBackgroundOpacity int    `gorm:"column:library_screen_custom_background_opacity;default:10" json:"themeLibraryScreenCustomBackgroundOpacity"`
	LibraryScreenCustomBackgroundBlur    string `gorm:"column:library_screen_custom_background_blur;default:none" json:"themeLibraryScreenCustomBackgroundBlur"`
	DisableLibraryScreenGenreSelector    bool   `gorm:"column:disable_library_screen_genre_selector" json:"themeDisableLibraryScreenGenreSelector"`

	// ── Página de Detalle ────────────────────────────────────────────────
	MediaPageBannerType               string `gorm:"column:media_page_banner_type;default:default" json:"themeMediaPageBannerType"`
	MediaPageBannerSize               string `gorm:"column:media_page_banner_size;default:default" json:"themeMediaPageBannerSize"`
	MediaPageBannerInfoBoxSize        string `gorm:"column:media_page_banner_info_box_size;default:default" json:"themeMediaPageBannerInfoBoxSize"`
	EnableMediaPageBlurredBackground  bool   `gorm:"column:enable_media_page_blurred_background;default:false" json:"themeEnableMediaPageBlurredBackground"`
	ShowEpisodeCardAnimeInfo          bool   `gorm:"column:show_episode_card_anime_info;default:true" json:"themeShowEpisodeCardAnimeInfo"`
	ShowAnimeUnwatchedCount           bool   `gorm:"column:show_anime_unwatched_count;default:true" json:"themeShowAnimeUnwatchedCount"`
	HideEpisodeCardDescription        bool   `gorm:"column:hide_episode_card_description" json:"themeHideEpisodeCardDescription"`
	HideDownloadedEpisodeCardFilename bool   `gorm:"column:hide_downloaded_episode_card_filename" json:"themeHideDownloadedEpisodeCardFilename"`

	// ── Ordenación y Listas ──────────────────────────────────────────────
	AnimeLibraryCollectionDefaultSorting string `gorm:"column:anime_library_collection_default_sorting;default:TITLE_ASC" json:"themeAnimeLibraryCollectionDefaultSorting"`

	// ── Avanzado ──────────────────────────────────────────────────────────
	CustomCSS         string      `gorm:"column:custom_css" json:"themeCustomCSS"`
	MobileCustomCSS   string      `gorm:"column:mobile_custom_css" json:"themeMobileCustomCSS"`
	UnpinnedMenuItems StringSlice `gorm:"column:unpinned_menu_items;type:text" json:"themeUnpinnedMenuItems"`

	// ── Audio e Interfaz ──────────────────────────────────────────────────
	BgMusicEnabled       bool              `gorm:"column:bg_music_enabled;default:true" json:"bgMusicEnabled"`
	BgMusicVolume        float64           `gorm:"column:bg_music_volume;default:0.25" json:"bgMusicVolume"`
	BgMusicDir           string            `gorm:"column:bg_music_dir" json:"bgMusicDir"`
	BgMusicTracks        BgMusicTrackSlice `gorm:"column:bg_music_tracks;type:text" json:"bgMusicTracks"`
	SeriesSoundtrackMode bool              `gorm:"column:series_soundtrack_mode;default:true" json:"seriesSoundtrackMode"`
	UiSoundsEnabled      bool              `gorm:"column:ui_sounds_enabled;default:true" json:"uiSoundsEnabled"`
	UiSoundsVolume       float64           `gorm:"column:ui_sounds_volume;default:1.0" json:"uiSoundsVolume"`
}

type MediastreamSettings struct {
	BaseModel
	TranscodeEnabled               bool   `gorm:"column:transcode_enabled" json:"transcodeEnabled"`
	FfmpegPath                     string `gorm:"column:ffmpeg_path" json:"ffmpegPath"`
	FfprobePath                    string `gorm:"column:ffprobe_path" json:"ffprobePath"`
	PreTranscodeLibraryDir         string `gorm:"column:pre_transcode_library_dir" json:"preTranscodeLibraryDir"`
	TranscodeHwAccel               string `gorm:"column:transcode_hw_accel" json:"transcodeHwAccel"`
	TranscodePreset                string `gorm:"column:transcode_preset" json:"transcodePreset"`
	TranscodeHwAccelCustomSettings string `gorm:"column:transcode_hw_accel_custom_settings" json:"transcodeHwAccelCustomSettings"`
	PreTranscodeEnabled            bool   `gorm:"column:pre_transcode_enabled" json:"preTranscodeEnabled"`
	TranscodeThreads               int    `gorm:"column:transcode_threads" json:"transcodeThreads"`
	DirectPlayOnly                 bool   `gorm:"column:direct_play_only" json:"directPlayOnly"`
	// DisableAutoSwitchToDirectPlay apaga la optimización que evita transcodificar
	// un archivo que el cliente ya puede decodificar nativamente.
	DisableAutoSwitchToDirectPlay bool `gorm:"column:disable_auto_switch_to_direct_play" json:"disableAutoSwitchToDirectPlay"`
	// Perfil de rendimiento UI (antes solo-localStorage, ahora persistido).
	PerformanceProfile  string `gorm:"column:performance_profile;default:auto" json:"performanceProfile"`
	AutoGovernorEnabled bool   `gorm:"column:auto_governor_enabled;default:true" json:"autoGovernorEnabled"`
}

type GhostAssociatedMedia struct {
	BaseModel
	Path            string  `gorm:"column:path;index" json:"path"`
	TargetMediaID   int     `json:"targetMediaId"`
	GhostMatchCount int     `json:"ghostMatchCount"`
	AlgorithmScore  float64 `json:"algorithmScore"`
	UserResolved    bool    `json:"userResolved"`
	OriginalTitle   string  `json:"originalTitle"`
	Confidence      float64 `json:"confidence"`
}

// MediaSourcePreference fija de qué origen se reproduce una serie.
// Sin fila = automático (local primero, luego nube).
type MediaSourcePreference struct {
	MediaID   int       `gorm:"primaryKey;autoIncrement:false" json:"mediaId"`
	Source    string    `gorm:"not null" json:"source"` // "local" | "cloud"
	UpdatedAt time.Time `json:"updatedAt"`
}

// MediaAudioPreference fija el perfil de audio con el que se reproduce una serie
// (latino, castellano, japanese, english, auto). Sin fila = el perfil global de Ajustes.
type MediaAudioPreference struct {
	MediaID      int       `gorm:"primaryKey;autoIncrement:false" json:"mediaId"`
	AudioProfile string    `gorm:"not null" json:"audioProfile"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

type MediaFiller struct {
	BaseModel
	Data          []byte    `json:"data"`
	MediaID       int       `gorm:"column:media_id;index:idx_media_filler" json:"mediaId"`
	Provider      string    `gorm:"column:provider;index:idx_media_filler" json:"provider"`
	Slug          string    `json:"slug"`
	LastFetchedAt time.Time `json:"lastFetchedAt"`
}

// MetadataCache stores raw JSON responses from metadata providers (TMDB, AniList, etc.)
// to avoid redundant API calls across different scan sessions.
type MetadataCache struct {
	BaseModel
	Provider  string    `gorm:"column:provider;uniqueIndex:idx_provider_key" json:"provider"`
	Key       string    `gorm:"column:key;uniqueIndex:idx_provider_key" json:"key"`
	Value     []byte    `gorm:"column:value" json:"value"`
	ExpiresAt time.Time `gorm:"column:expires_at;index" json:"expiresAt"`
}

type EpisodeSkipTime struct {
	BaseModel
	MediaID       int     `gorm:"column:media_id;uniqueIndex:idx_media_skip" json:"mediaId"`
	EpisodeNumber int     `gorm:"column:episode_number;uniqueIndex:idx_media_skip" json:"episodeNumber"`
	OpStart       float64 `gorm:"column:op_start" json:"opStart"`
	OpEnd         float64 `gorm:"column:op_end" json:"opEnd"`
	// EdOffset es el tiempo absoluto (en segundos) de inicio del outro.
	EdOffset float64 `gorm:"column:ed_offset" json:"edOffset"`
	// EdEnd es el tiempo absoluto (en segundos) de fin del outro. 0 significa hasta el final.
	EdEnd        float64 `gorm:"column:ed_end" json:"edEnd"`
	RecapStart   float64 `gorm:"column:recap_start" json:"recapStart"`
	RecapEnd     float64 `gorm:"column:recap_end" json:"recapEnd"`
	PreviewStart float64 `gorm:"column:preview_start" json:"previewStart"`
	PreviewEnd   float64 `gorm:"column:preview_end" json:"previewEnd"`
	Source       string  `gorm:"column:source;default:legacy" json:"source"`
	Confidence   float64 `gorm:"column:confidence;default:0" json:"confidence"`
}

// GoogleDriveSettings: DisableAutoSync apaga el escaneo automático de Drive (al arrancar,
// al cambiar de carpeta y cada ScanIntervalMinutes). Va en negativo para que las filas
// existentes, sin la columna, queden con la sincronización encendida.
type GoogleDriveSettings struct {
	Enabled             bool   `gorm:"column:enabled;default:false" json:"enabled"`
	ClientID            string `gorm:"column:client_id" json:"clientId"`
	ClientSecret        string `gorm:"column:client_secret" json:"clientSecret"`
	RefreshToken        string `gorm:"column:refresh_token" json:"refreshToken"`
	FolderID            string `gorm:"column:folder_id" json:"folderId"`
	FolderName          string `gorm:"column:folder_name" json:"folderName"`
	DisableAutoSync     bool   `gorm:"column:disable_auto_sync" json:"disableAutoSync"`
	ScanIntervalMinutes int    `gorm:"column:scan_interval_minutes" json:"scanIntervalMinutes"`
}

type ChronologyMomentTime struct {
	BaseModel
	MomentKey string `gorm:"column:moment_key;uniqueIndex;not null" json:"momentKey"`
	Seconds   int    `gorm:"column:seconds;not null" json:"seconds"`
}

// ChronologySpanOverride es la marca manual de visto/no visto de un lapso de la
// cronología (ids de dragonball_story_spans.json). Pisa el avance calculado a
// partir del historial de reproducción.
type ChronologySpanOverride struct {
	BaseModel
	AccountID uint   `gorm:"column:account_id;uniqueIndex:idx_chronology_span_account;not null" json:"accountId"`
	SpanID    string `gorm:"column:span_id;uniqueIndex:idx_chronology_span_account;not null" json:"spanId"`
	Watched   bool   `gorm:"column:watched;not null" json:"watched"`
}
