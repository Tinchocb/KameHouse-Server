package handlers

import (
	"encoding/json"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"
	"kamehouse/internal/core"
	"kamehouse/internal/database/models"
	"kamehouse/internal/mediastream"
	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/util/filecache"
)

func TestFillForwardHeuristic(t *testing.T) {
	siblings := []models.EpisodeSkipTime{
		{
			MediaID:       10,
			EpisodeNumber: 1,
			OpStart:       60.0,
			OpEnd:         150.0,
			EdOffset:      1320.0,
			EdEnd:         1410.0,
		},
		{
			MediaID:       10,
			EpisodeNumber: 2,
			OpStart:       61.0,
			OpEnd:         150.0,
			EdOffset:      1321.0,
			EdEnd:         1410.0,
		},
	}

	// Caso: episodio 3 sin marcas pero con 2 episodios previos consistentes en OP y ED
	res := fillForwardHeuristic(siblings, 3)
	if res == nil {
		t.Fatalf("se esperaba heurística fill-forward para episodio 3")
	}
	if res.Source != "heuristic" {
		t.Errorf("fuente esperada 'heuristic', got '%s'", res.Source)
	}
	if res.OpStart == 0 || res.OpEnd == 0 {
		t.Errorf("se esperaba OP propagado, got OpStart=%v, OpEnd=%v", res.OpStart, res.OpEnd)
	}
	if res.EdOffset == 0 {
		t.Errorf("se esperaba ED propagado, got EdOffset=%v", res.EdOffset)
	}

	// Caso: menos de 2 episodios
	single := []models.EpisodeSkipTime{siblings[0]}
	if fillForwardHeuristic(single, 2) != nil {
		t.Errorf("no debería propagar con menos de 2 episodios")
	}

	// Caso: episodios previos con offsets inconsistentes de ED (> 3s)
	inconsistent := []models.EpisodeSkipTime{
		{
			MediaID:       10,
			EpisodeNumber: 1,
			OpStart:       60.0,
			OpEnd:         150.0,
			EdOffset:      1200.0,
		},
		{
			MediaID:       10,
			EpisodeNumber: 2,
			OpStart:       60.5,
			OpEnd:         150.0,
			EdOffset:      1350.0, // 150s de diferencia
		},
	}
	resInc := fillForwardHeuristic(inconsistent, 3)
	if resInc == nil {
		t.Fatalf("se esperaba propagar OP consistente")
	}
	if resInc.EdOffset != 0 {
		t.Errorf("no debería haber propagado ED inconsistente, got EdOffset=%v", resInc.EdOffset)
	}

	// Caso: episodios previos con OP de distinta duración (> 3s)
	diffOpDur := []models.EpisodeSkipTime{
		{MediaID: 10, EpisodeNumber: 1, OpStart: 0, OpEnd: 90},
		{MediaID: 10, EpisodeNumber: 2, OpStart: 0, OpEnd: 115},
	}
	if got := fillForwardHeuristic(diffOpDur, 3); got != nil {
		t.Errorf("no debería propagar OP con duración inconsistente (90s vs 115s), got %+v", got)
	}
}

func TestShouldTriggerOpportunisticSkipScan(t *testing.T) {
	require.False(t, shouldTriggerOpportunisticSkipScan(nil))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "propagated", EdOffset: 0}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "propagated", EdOffset: 1300}))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "aniskip", OpEnd: 90, EdOffset: 1300, RecapEnd: 0, PreviewEnd: 1420}))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "aniskip", OpEnd: 90, EdOffset: 1300, RecapEnd: 130, PreviewEnd: 0}))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "aniskip", OpEnd: 90, EdOffset: 0, RecapEnd: 130, PreviewEnd: 1420}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "aniskip", OpEnd: 90, EdOffset: 1300, RecapEnd: 130, PreviewEnd: 1420}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "manual", OpEnd: 90, EdOffset: 0}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "manual", OpEnd: 90, EdOffset: 1400}, 1281.3))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "animethemes", OpEnd: 90, EdOffset: 1300, RecapEnd: 0, PreviewEnd: 1420}))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "animethemes", OpEnd: 90, EdOffset: 1300, RecapEnd: 130, PreviewEnd: 0}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "animethemes", OpEnd: 90, EdOffset: 1300, RecapEnd: 130, PreviewEnd: 1420}))
	// Non-manual rows with missing ED (EdOffset == 0) must trigger opportunistic rescan.
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "subtitle", OpEnd: 90, EdOffset: 0}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "subtitle", OpEnd: 90, EdOffset: 1350}))
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "fpcross", OpEnd: 90, EdOffset: 0}))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "fpcross", OpEnd: 90, EdOffset: 1350}))
	// Non-manual rows with EdOffset >= known duration (e.g. Kai E013) must trigger rescan.
	require.True(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "aniskip", OpEnd: 90, EdOffset: 1291, RecapEnd: 120, PreviewEnd: 1280}, 1281.3))
	require.False(t, shouldTriggerOpportunisticSkipScan(&models.EpisodeSkipTime{Source: "aniskip", OpEnd: 90, EdOffset: 1200, RecapEnd: 120, PreviewEnd: 1270}, 1281.3))
}

func TestGetAndSaveSkipTimes_NormalizesOverlapWithoutMutatingCache(t *testing.T) {
	h, _ := newChronologyQueryFixture(t)
	defer invalidateSkipTimesCache(123)

	rows := []models.EpisodeSkipTime{
		// Ep 1: post-OP overlap [86..130] vs OP [0..90] -> trimmed to [90..130]
		{MediaID: 123, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, RecapStart: 86, RecapEnd: 130, Source: "aniskip", Confidence: 0.9},
		// Ep 2: full containment [10..80] inside OP [0..90] -> cleared to [0..0]
		{MediaID: 123, EpisodeNumber: 2, OpStart: 0, OpEnd: 90, RecapStart: 10, RecapEnd: 80, Source: "aniskip", Confidence: 0.9},
		// Ep 3: pre-OP overlap [5..40] vs OP [35..125] -> trimmed to [5..35]
		{MediaID: 123, EpisodeNumber: 3, OpStart: 35, OpEnd: 125, RecapStart: 5, RecapEnd: 40, Source: "aniskip", Confidence: 0.9},
		// Ep 4: small 10s gap [100..130] after OP [0..90] -> preserved for frontend chapter guard
		{MediaID: 123, EpisodeNumber: 4, OpStart: 0, OpEnd: 90, RecapStart: 100, RecapEnd: 130, Source: "aniskip", Confidence: 0.9},
	}
	require.NoError(t, h.App.Database.Gorm().Create(&rows).Error)

	getEp := func(ep int) models.EpisodeSkipTime {
		rec := skipIdentityRequest(t, h, "GET", "?mediaId=123&episodeNumber="+strconv.Itoa(ep), "")
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var resp struct {
			Data models.EpisodeSkipTime `json:"data"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
		return resp.Data
	}

	d1 := getEp(1)
	require.Equal(t, float64(90), d1.RecapStart)
	require.Equal(t, float64(130), d1.RecapEnd)
	// Cached slice element must remain unmutated.
	cached := h.getOrLoadSkipTimes(123)
	require.Len(t, cached, 4)
	require.Equal(t, float64(86), cached[0].RecapStart)

	d2 := getEp(2)
	require.Equal(t, float64(0), d2.RecapStart)
	require.Equal(t, float64(0), d2.RecapEnd)

	d3 := getEp(3)
	require.Equal(t, float64(5), d3.RecapStart)
	require.Equal(t, float64(35), d3.RecapEnd)

	d4 := getEp(4)
	require.Equal(t, float64(100), d4.RecapStart)
	require.Equal(t, float64(130), d4.RecapEnd)

	// POST with partial overlap normalizes before persisting.
	rec := skipIdentityRequest(t, h, "POST", "", `{"mediaId":123,"episodeNumber":5,"opStart":0,"opEnd":90,"recapStart":88,"recapEnd":130,"source":"aniskip","confidence":0.9}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	d5 := getEp(5)
	require.Equal(t, float64(90), d5.RecapStart)
	require.Equal(t, float64(130), d5.RecapEnd)
}

func TestGetAndSaveSkipTimes_DropsBogusAniskipRecap(t *testing.T) {
	h, _ := newChronologyQueryFixture(t)
	defer invalidateSkipTimesCache(124)

	// Seed bogus mid-episode community recap (DBS E001 style: 143.33..233.33 after OP 0..85)
	// and a manual recap in the same position (must be preserved).
	rows := []models.EpisodeSkipTime{
		{MediaID: 124, EpisodeNumber: 1, OpStart: 0, OpEnd: 85, RecapStart: 143.33, RecapEnd: 233.33, EdOffset: 1320, EdEnd: 1380, PreviewStart: 1385, PreviewEnd: 1410, Source: "aniskip", Confidence: 5},
		{MediaID: 124, EpisodeNumber: 2, OpStart: 0, OpEnd: 85, RecapStart: 143.33, RecapEnd: 233.33, EdOffset: 1320, EdEnd: 1380, Source: "manual", Confidence: 1},
	}
	require.NoError(t, h.App.Database.Gorm().Create(&rows).Error)

	getEp := func(ep int) models.EpisodeSkipTime {
		rec := skipIdentityRequest(t, h, "GET", "?mediaId=124&episodeNumber="+strconv.Itoa(ep), "")
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var resp struct {
			Data models.EpisodeSkipTime `json:"data"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
		return resp.Data
	}

	d1 := getEp(1)
	require.Equal(t, float64(0), d1.RecapStart)
	require.Equal(t, float64(0), d1.RecapEnd)
	require.True(t, shouldTriggerOpportunisticSkipScan(&d1), "cleared bogus aniskip recap must allow opportunistic rescan")

	d2 := getEp(2)
	require.Equal(t, 143.33, d2.RecapStart)
	require.Equal(t, 233.33, d2.RecapEnd)

	// POSTing a bogus aniskip recap drops it before saving.
	rec := skipIdentityRequest(t, h, "POST", "", `{"mediaId":124,"episodeNumber":3,"opStart":0,"opEnd":85,"recapStart":150,"recapEnd":230,"source":"aniskip","confidence":3}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	d3 := getEp(3)
	require.Equal(t, float64(0), d3.RecapStart)
	require.Equal(t, float64(0), d3.RecapEnd)
}

func TestSaveSkipTimes_ProtectsHigherTrustAndPreservesRecapPreview(t *testing.T) {
	h, media := newChronologyQueryFixture(t)
	logger := zerolog.Nop()
	h.App.Logger = &logger
	defer invalidateSkipTimesCache(123)

	// Seed:
	// - Ep 1: manual row (must never be overwritten by non-manual POST)
	// - Ep 2: animethemes with OP+Recap+Preview but missing ED (aniskip POST fills ED without losing source/OP/Recap/Preview)
	// - Ep 3: aniskip with OP+Recap+Preview (partial aniskip POST omitting recap/preview must preserve them)
	seed := []models.EpisodeSkipTime{
		{MediaID: 123, EpisodeNumber: 1, OpStart: 5, OpEnd: 95, EdOffset: 1300, EdEnd: 1390, RecapStart: 95, RecapEnd: 140, PreviewStart: 1395, PreviewEnd: 1420, Source: "manual", Confidence: 1},
		{MediaID: 123, EpisodeNumber: 2, OpStart: 0, OpEnd: 90, RecapStart: 90, RecapEnd: 135, PreviewStart: 1390, PreviewEnd: 1420, Source: "animethemes", Confidence: 0.95},
		{MediaID: 123, EpisodeNumber: 3, OpStart: 0, OpEnd: 88, EdOffset: 1300, EdEnd: 1380, RecapStart: 88, RecapEnd: 130, PreviewStart: 1385, PreviewEnd: 1410, Source: "aniskip", Confidence: 2},
	}
	require.NoError(t, h.App.Database.Gorm().Create(&seed).Error)

	getEp := func(ep int) models.EpisodeSkipTime {
		rec := skipIdentityRequest(t, h, "GET", "?mediaId=123&episodeNumber="+strconv.Itoa(ep), "")
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var resp struct {
			Data models.EpisodeSkipTime `json:"data"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
		return resp.Data
	}

	// 1. aniskip POST cannot overwrite manual row
	rec := skipIdentityRequest(t, h, "POST", "", `{"mediaId":123,"episodeNumber":1,"opStart":0,"opEnd":85,"edOffset":1290,"edEnd":1380,"source":"aniskip","confidence":5}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	d1 := getEp(1)
	require.Equal(t, "manual", d1.Source)
	require.Equal(t, float64(5), d1.OpStart)
	require.Equal(t, float64(95), d1.OpEnd)
	require.Equal(t, float64(140), d1.RecapEnd)
	require.Equal(t, float64(1420), d1.PreviewEnd)

	// 2. aniskip POST on animethemes fills missing ED while preserving animethemes OP, Recap, Preview & Source
	rec = skipIdentityRequest(t, h, "POST", "", `{"mediaId":123,"episodeNumber":2,"opStart":2,"opEnd":86,"edOffset":1305,"edEnd":1385,"source":"aniskip","confidence":4}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	d2 := getEp(2)
	require.Equal(t, "animethemes", d2.Source)
	require.Equal(t, float64(0), d2.OpStart)
	require.Equal(t, float64(90), d2.OpEnd)
	require.Equal(t, float64(1305), d2.EdOffset)
	require.Equal(t, float64(1385), d2.EdEnd)
	require.Equal(t, float64(90), d2.RecapStart)
	require.Equal(t, float64(135), d2.RecapEnd)
	require.Equal(t, float64(1390), d2.PreviewStart)
	require.Equal(t, float64(1420), d2.PreviewEnd)

	// 3. partial aniskip POST (e.g. TV client without preview/recap) preserves existing recap & preview
	rec = skipIdentityRequest(t, h, "POST", "", `{"mediaId":123,"episodeNumber":3,"opStart":0,"opEnd":90,"edOffset":1300,"edEnd":1380,"source":"aniskip","confidence":5}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	d3 := getEp(3)
	require.Equal(t, float64(90), d3.RecapStart)
	require.Equal(t, float64(130), d3.RecapEnd)
	require.Equal(t, float64(1385), d3.PreviewStart)
	require.Equal(t, float64(1410), d3.PreviewEnd)

	// 4. applyToSeason does not overwrite manual/animethemes episodes in the same season
	eps := []models.LibraryEpisode{
		{LibraryMediaID: media.ID, SeasonNumber: 2, EpisodeNumber: 1, AbsoluteNumber: 1},
		{LibraryMediaID: media.ID, SeasonNumber: 2, EpisodeNumber: 2, AbsoluteNumber: 2},
		{LibraryMediaID: media.ID, SeasonNumber: 2, EpisodeNumber: 4, AbsoluteNumber: 4},
	}
	require.NoError(t, h.App.Database.Gorm().Create(&eps).Error)
	rec = skipIdentityRequest(t, h, "POST", "", `{"mediaId":123,"episodeNumber":4,"opStart":1,"opEnd":91,"source":"manual","confidence":1,"applyToSeason":true}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.Equal(t, "manual", getEp(1).Source)
	require.Equal(t, float64(5), getEp(1).OpStart)
	require.Equal(t, "animethemes", getEp(2).Source)
	require.Equal(t, float64(0), getEp(2).OpStart)
}

type nopTestWSEventManager struct{}

func (nopTestWSEventManager) SendEvent(string, interface{})                    {}
func (nopTestWSEventManager) SendEventTo(string, string, interface{}, ...bool) {}

func TestHandlerTranscodeActive_ClearsAfterShutdown(t *testing.T) {
	base := t.TempDir()
	fc, err := filecache.NewCacher(base)
	require.NoError(t, err)
	logger := zerolog.Nop()

	repo := mediastream.NewRepository(&mediastream.NewRepositoryOptions{
		Logger:         &logger,
		WSEventManager: nopTestWSEventManager{},
		FileCacher:     fc,
	})
	t.Cleanup(repo.OnCleanup)

	app := &core.App{}
	app.MediastreamRepository = repo
	h := &Handler{App: app}
	require.False(t, h.transcodeActive(), "uninitialized repo must not report active")

	settings := &models.MediastreamSettings{
		TranscodeEnabled: true,
		TranscodeHwAccel: "disabled",
		TranscodeThreads: 1,
	}
	require.True(t, repo.InitializeModules(settings, base, filepath.Join(base, "transcode")))
	require.False(t, h.transcodeActive(), "idle transcoder must not report active")

	// Seed cached MediaInfo for a remote Drive MKV with AC3 audio (triggers audio transcode).
	remotePath := "http://127.0.0.1:43211/api/v1/drive/play?fileId=dbz245&ext=mkv"
	hash, err := videofile.GetHashFromPath(remotePath)
	require.NoError(t, err)
	mi := &videofile.MediaInfo{
		Sha:       hash,
		Path:      remotePath,
		Extension: "mkv",
		Duration:  1480.26,
		Video:     &videofile.Video{Codec: "h264", PixFmt: "yuv420p", Width: 1920, Height: 1080},
		Videos:    []videofile.Video{{Codec: "h264", PixFmt: "yuv420p", Width: 1920, Height: 1080}},
		Audios:    []videofile.Audio{{Index: 0, Codec: "ac3", Channels: 2, IsDefault: true}},
	}
	bucket := filecache.NewBucket(videofile.MediaInfoBucketName, 30*24*time.Hour)
	require.NoError(t, fc.Set(bucket, hash, mi))

	mc, err := repo.RequestTranscodeStream(remotePath, "client-dbz", true, nil)
	require.NoError(t, err)
	require.Equal(t, mediastream.StreamTypeTranscode, mc.StreamType)
	require.True(t, h.transcodeActive(), "active transcode client must report true")

	// After ShutdownTranscodeStream, mediaContainers still caches the container (so
	// ActiveVideoFileHashes stays non-empty), but transcodeActive() must return false.
	repo.ShutdownTranscodeStream("client-dbz")
	require.Contains(t, repo.ActiveVideoFileHashes(), hash)
	require.False(t, h.transcodeActive(), "transcodeActive must return false after ShutdownTranscodeStream")
}
