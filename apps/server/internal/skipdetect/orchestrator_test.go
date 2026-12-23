package skipdetect

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	ffprobe "gopkg.in/vansante/go-ffprobe.v2"

	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/database/models/dto"
	"kamehouse/internal/mediastream/extsubs"
	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/mkvsubs"
	"kamehouse/internal/mkvsubs/mkvtest"
	"kamehouse/internal/util"
	"kamehouse/internal/util/filecache"
)

// randFP genera un fingerprint de n items pseudo-aleatorios con seed fija: los
// valores quedan tan separados en distancia de Hamming que solo matchean consigo
// mismos, lo que hace determinista el alineamiento sin necesidad de fpcalc.
func randFP(rng *rand.Rand, n int) []int {
	fp := make([]int, n)
	for i := range fp {
		fp[i] = int(rng.Uint32())
	}
	return fp
}

// embed construye un "episodio" = relleno + theme + relleno, con el theme
// arrancando en el item `prefix`. Devuelve el episodio y el índice de inicio.
func embed(rng *rand.Rand, theme []int, prefix, suffix int) []int {
	ep := make([]int, 0, prefix+len(theme)+suffix)
	ep = append(ep, randFP(rng, prefix)...)
	ep = append(ep, theme...)
	ep = append(ep, randFP(rng, suffix)...)
	return ep
}

func approx(got, want, tol float64) bool {
	d := got - want
	if d < 0 {
		d = -d
	}
	return d <= tol
}

func TestBestThemeMatch_AlignsThemeOntoEpisode(t *testing.T) {
	rng := rand.New(rand.NewSource(42))

	const prefix = 300
	theme := randFP(rng, 250)
	ep := embed(rng, theme, prefix, 300)

	themeDur := float64(len(theme)) * chromaprintHopSeconds // ~31 s
	fp := func(_ Theme) *themeFingerprint {
		return &themeFingerprint{fp: theme, dur: themeDur}
	}
	themes := []Theme{{Slug: "OP1", Type: "OP", Episodes: "1-12", AudioURL: "u"}}

	const windowOffset = 5.0
	start, end, score, ok := bestThemeMatch(ep, windowOffset, themes, 3, fp)
	if !ok {
		t.Fatal("bestThemeMatch no encontró el theme embebido")
	}

	// El theme arranca en el item `prefix`; start = windowOffset + prefix*hop.
	wantStart := windowOffset + float64(prefix)*chromaprintHopSeconds
	tol := 2 * chromaprintHopSeconds // ~0.25 s (recorte de bordes por densidad)
	if !approx(start, wantStart, tol) {
		t.Errorf("start = %.3f, want ~%.3f (±%.3f)", start, wantStart, tol)
	}
	// La ventana usa la duración del theme como largo, no el borde del match.
	if !approx(end-start, themeDur, 1e-9) {
		t.Errorf("largo = %.3f, want = themeDur %.3f", end-start, themeDur)
	}
	if score < athMinScore {
		t.Errorf("score = %.3f, want >= %.2f", score, athMinScore)
	}
}

func TestBestThemeMatch_SkipsThemeOutOfEpisodeRange(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	theme := randFP(rng, 250)
	ep := embed(rng, theme, 200, 200)

	fp := func(_ Theme) *themeFingerprint {
		return &themeFingerprint{fp: theme, dur: float64(len(theme)) * chromaprintHopSeconds}
	}
	// El theme aplica solo a los eps 50-60; el episodio 3 no está en rango.
	themes := []Theme{{Slug: "OP2", Type: "OP", Episodes: "50-60", AudioURL: "u"}}

	if _, _, _, ok := bestThemeMatch(ep, 0, themes, 3, fp); ok {
		t.Error("bestThemeMatch matcheó un theme fuera del rango de episodios")
	}
}

func TestBestThemeMatch_PicksHigherScoreCandidate(t *testing.T) {
	rng := rand.New(rand.NewSource(99))

	// theme A embebido limpio (matchea fuerte). theme B no aparece en el episodio.
	themeA := randFP(rng, 250)
	themeB := randFP(rng, 250)
	ep := embed(rng, themeA, 300, 300)

	fp := func(th Theme) *themeFingerprint {
		if th.Slug == "OP1" {
			return &themeFingerprint{fp: themeA, dur: float64(len(themeA)) * chromaprintHopSeconds}
		}
		return &themeFingerprint{fp: themeB, dur: float64(len(themeB)) * chromaprintHopSeconds}
	}
	themes := []Theme{
		{Slug: "OP2", Type: "OP", Episodes: "1-12", AudioURL: "b"}, // no está en el ep
		{Slug: "OP1", Type: "OP", Episodes: "1-12", AudioURL: "a"}, // sí está
	}

	start, _, _, ok := bestThemeMatch(ep, 0, themes, 5, fp)
	if !ok {
		t.Fatal("bestThemeMatch no eligió al candidato que sí matchea")
	}
	wantStart := float64(300) * chromaprintHopSeconds
	if !approx(start, wantStart, 2*chromaprintHopSeconds) {
		t.Errorf("eligió el candidato equivocado: start = %.3f, want ~%.3f", start, wantStart)
	}
}

// skipRow arma una fila existente mínima para los tests de buildRows.
func skipRow(source string, opStart, opEnd, edOffset, edEnd float64) models.EpisodeSkipTime {
	return models.EpisodeSkipTime{Source: source, OpStart: opStart, OpEnd: opEnd, EdOffset: edOffset, EdEnd: edEnd}
}

func TestBuildRows_SourcePrecedence(t *testing.T) {
	d := &Detector{}

	cases := []struct {
		name        string
		existing    map[int]models.EpisodeSkipTime
		result      detResult
		wantRow     bool
		wantOpStart float64
	}{
		{
			name:     "manual nunca se pisa",
			existing: map[int]models.EpisodeSkipTime{1: skipRow("manual", 10, 100, 0, 0)},
			result:   detResult{OpStart: 5, OpEnd: 95, Source: "animethemes", Confidence: 1},
			wantRow:  false,
		},
		{
			name:     "animethemes previo no se re-escribe",
			existing: map[int]models.EpisodeSkipTime{1: skipRow("animethemes", 10, 100, 0, 0)},
			result:   detResult{OpStart: 5, OpEnd: 95, Source: "animethemes", Confidence: 1},
			wantRow:  false,
		},
		{
			name:        "aniskip cede ante el Método A",
			existing:    map[int]models.EpisodeSkipTime{1: skipRow("aniskip", 10, 100, 0, 0)},
			result:      detResult{OpStart: 12.5, OpEnd: 102.5, Source: "animethemes", Confidence: 1},
			wantRow:     true,
			wantOpStart: 12.5,
		},
		{
			name:        "aniskip cede ante fpcross (audio medido en el archivo)",
			existing:    map[int]models.EpisodeSkipTime{1: skipRow("aniskip", 10, 100, 0, 0)},
			result:      detResult{OpStart: 12.5, OpEnd: 102.5, Source: "fpcross", Confidence: 0.8},
			wantRow:     true,
			wantOpStart: 12.5,
		},
		{
			name:        "aniskip cede ante subtitle de alta confianza",
			existing:    map[int]models.EpisodeSkipTime{1: skipRow("aniskip", 10, 100, 0, 0)},
			result:      detResult{OpStart: 0, OpEnd: 85, Source: "subtitle", Confidence: 0.85},
			wantRow:     true,
			wantOpStart: 0,
		},
		{
			name:     "aniskip NO cede ante subtitle de baja confianza",
			existing: map[int]models.EpisodeSkipTime{1: skipRow("aniskip", 10, 100, 0, 0)},
			result:   detResult{OpStart: 12.5, OpEnd: 102.5, Source: "subtitle", Confidence: 0.6},
			wantRow:  false,
		},
		{
			name:     "aniskip NO cede ante heuristic",
			existing: map[int]models.EpisodeSkipTime{1: skipRow("aniskip", 10, 100, 0, 0)},
			result:   detResult{OpStart: 12.5, OpEnd: 102.5, Source: "heuristic", Confidence: 0.55},
			wantRow:  false,
		},
		{
			name:        "fuente de baja confianza se reemplaza",
			existing:    map[int]models.EpisodeSkipTime{1: skipRow("heuristic", 0, 85, 0, 0)},
			result:      detResult{OpStart: 12.5, OpEnd: 102.5, Source: "fpcross", Confidence: 0.8},
			wantRow:     true,
			wantOpStart: 12.5,
		},
		{
			name:        "sin fila previa se persiste",
			existing:    map[int]models.EpisodeSkipTime{},
			result:      detResult{OpStart: 12.5, OpEnd: 102.5, Source: "animethemes", Confidence: 1},
			wantRow:     true,
			wantOpStart: 12.5,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rows := d.buildRows(7, map[int]detResult{1: tc.result}, tc.existing)
			if got := len(rows) > 0; got != tc.wantRow {
				t.Fatalf("persistió = %v, want %v (rows: %+v)", got, tc.wantRow, rows)
			}
			if tc.wantRow && rows[0].OpStart != tc.wantOpStart {
				t.Errorf("OpStart = %v, want %v", rows[0].OpStart, tc.wantOpStart)
			}
		})
	}
}

// Cuando A resuelve solo un lado (p. ej. la OP, porque el ED tiene narración
// solapada y no matchea), el otro lado de la fila aniskip debe conservarse en
// vez de quedar en cero.
func TestBuildRows_AniskipOverride_PreservesUnmatchedSide(t *testing.T) {
	d := &Detector{}
	existing := map[int]models.EpisodeSkipTime{
		1: {MediaID: 7, EpisodeNumber: 1, Source: "aniskip", OpStart: 10, OpEnd: 100, RecapStart: 100, RecapEnd: 140, EdOffset: 1300, EdEnd: 1390, PreviewStart: 1395, PreviewEnd: 1425},
		2: {MediaID: 7, EpisodeNumber: 2, Source: "aniskip", OpStart: 0, OpEnd: 90, EdOffset: 1381, EdEnd: 1479, PreviewStart: 1400, PreviewEnd: 1430},
		3: {MediaID: 7, EpisodeNumber: 3, Source: "aniskip", OpStart: 16, OpEnd: 106, EdOffset: 1295, EdEnd: 1355, PreviewStart: 1356, PreviewEnd: 1385},
	}
	results := map[int]detResult{
		// AnimeThemes mide solo OP -> conserva ED, Recap y Preview válidos.
		1: {OpStart: 12.5, OpEnd: 102.5, Source: "animethemes", Confidence: 1},
		// fpcross mide ED real [1352.5, 1452.5] -> conserva OP de aniskip y descarta Preview conflictivo (< EdEnd - 2).
		2: {EdOffset: 1352.5, EdEnd: 1452.5, Source: "fpcross", Confidence: 0.85},
		// subtitle high-conf mide OP real [0, 85] -> conserva ED y Preview no conflictivo de aniskip.
		3: {OpStart: 0, OpEnd: 85, Source: "subtitle", Confidence: 0.85},
	}

	rows := d.buildRows(7, results, existing)
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
	byEp := make(map[int]models.EpisodeSkipTime, len(rows))
	for _, r := range rows {
		byEp[r.EpisodeNumber] = r
	}

	r1 := byEp[1]
	if r1.OpStart != 12.5 || r1.OpEnd != 102.5 || r1.EdOffset != 1300 || r1.EdEnd != 1390 || r1.Source != "animethemes" {
		t.Errorf("ep1 = %+v, want animethemes OP [12.5,102.5] + preserved ED [1300,1390]", r1)
	}
	if r1.RecapStart != 102.5 || r1.RecapEnd != 140 || r1.PreviewStart != 1395 || r1.PreviewEnd != 1425 {
		t.Errorf("ep1 Recap/Preview = [%v,%v]/[%v,%v], want [102.5,140]/[1395,1425]", r1.RecapStart, r1.RecapEnd, r1.PreviewStart, r1.PreviewEnd)
	}

	r2 := byEp[2]
	if r2.Source != "fpcross" || r2.OpStart != 0 || r2.OpEnd != 90 || r2.EdOffset != 1352.5 || r2.EdEnd != 1452.5 {
		t.Errorf("ep2 = %+v, want fpcross ED [1352.5,1452.5] + preserved OP [0,90]", r2)
	}
	if r2.PreviewStart != 0 || r2.PreviewEnd != 0 {
		t.Errorf("ep2 conflicting Preview [%v,%v] must be dropped (< EdEnd-2)", r2.PreviewStart, r2.PreviewEnd)
	}

	r3 := byEp[3]
	if r3.Source != "subtitle" || r3.OpStart != 0 || r3.OpEnd != 85 || r3.EdOffset != 1295 || r3.EdEnd != 1355 || r3.PreviewStart != 1356 {
		t.Errorf("ep3 = %+v, want subtitle OP [0,85] + preserved ED/Preview", r3)
	}
}

// nilThemeFP simula un theme cuyo audio no se pudo descargar/huellar (fp == nil):
// el matcher debe saltarlo sin romperse.
func TestBestThemeMatch_SkipsUnfingerprintableTheme(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	ep := randFP(rng, 500)
	fp := func(_ Theme) *themeFingerprint { return nil }
	themes := []Theme{{Slug: "OP1", Type: "OP", Episodes: "", AudioURL: "u"}}
	if _, _, _, ok := bestThemeMatch(ep, 0, themes, 1, fp); ok {
		t.Error("bestThemeMatch no debería matchear con fingerprint nil")
	}
}

func TestCrossEpisodeSameSagaGuard(t *testing.T) {
	ep10 := episodeFile{EpisodeNumber: 10, SagaKey: "saga-1"}
	ep12 := episodeFile{EpisodeNumber: 12, SagaKey: "saga-1"}
	ep13 := episodeFile{EpisodeNumber: 13, SagaKey: "saga-2"}
	epNoSaga := episodeFile{EpisodeNumber: 14, SagaKey: ""}

	if !sameSaga(ep12, ep10) {
		t.Error("expected same-saga episodes (12 and 10, offset -2) to match")
	}
	if sameSaga(ep12, ep13) {
		t.Error("expected cross-saga episodes (12 and 13) to be isolated")
	}
	if !sameSaga(ep13, epNoSaga) {
		t.Error("expected empty SagaKey to remain permissive")
	}

	neighbors := neighborsOf(12)
	hasMinus2 := false
	for _, n := range neighbors {
		if n == 10 {
			hasMinus2 = true
		}
	}
	if !hasMinus2 {
		t.Errorf("neighborsOf(12) = %v, expected ep-2 (10) included", neighbors)
	}
}

func TestBuildRows_AniskipOverride_TrimsOverlappingRecap(t *testing.T) {
	d := &Detector{}
	existing := map[int]models.EpisodeSkipTime{
		1: {MediaID: 7, EpisodeNumber: 1, Source: "aniskip", OpStart: 0, OpEnd: 88, RecapStart: 88, RecapEnd: 130, EdOffset: 1300, EdEnd: 1390},
	}
	results := map[int]detResult{
		1: {OpStart: 0, OpEnd: 92, Source: "animethemes", Confidence: 1},
	}

	rows := d.buildRows(7, results, existing)
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].RecapStart != 92 || rows[0].RecapEnd != 130 {
		t.Fatalf("Recap = [%.1f, %.1f], want [92, 130] (trimmed to AnimeThemes OpEnd)", rows[0].RecapStart, rows[0].RecapEnd)
	}
}

func TestBuildRows_AnimethemesRecapPreviewEnrichment(t *testing.T) {
	d := &Detector{}

	t.Run("enriquece Recap manteniendo OP/ED/Source sin cambios", func(t *testing.T) {
		existing := map[int]models.EpisodeSkipTime{
			1: {MediaID: 7, EpisodeNumber: 1, Source: "animethemes", OpStart: 10, OpEnd: 100, EdOffset: 1300, EdEnd: 1390, Confidence: 1},
		}
		results := map[int]detResult{
			1: {OpStart: 10, OpEnd: 100, EdOffset: 1300, EdEnd: 1390, RecapStart: 100, RecapEnd: 140, Source: "animethemes", Confidence: 1},
		}
		rows := d.buildRows(7, results, existing)
		if len(rows) != 1 {
			t.Fatalf("rows = %d, want 1", len(rows))
		}
		if rows[0].Source != "animethemes" || rows[0].OpStart != 10 || rows[0].OpEnd != 100 || rows[0].EdOffset != 1300 || rows[0].EdEnd != 1390 {
			t.Fatalf("OP/ED/Source alterados inesperadamente: %+v", rows[0])
		}
		if rows[0].RecapStart != 100 || rows[0].RecapEnd != 140 {
			t.Fatalf("Recap = [%.1f, %.1f], want [100, 140]", rows[0].RecapStart, rows[0].RecapEnd)
		}
	})

	t.Run("agrega Preview faltante aunque Recap ya exista", func(t *testing.T) {
		existing := map[int]models.EpisodeSkipTime{
			1: {MediaID: 7, EpisodeNumber: 1, Source: "animethemes", OpStart: 10, OpEnd: 100, RecapStart: 100, RecapEnd: 140, EdOffset: 1300, EdEnd: 1390, Confidence: 1},
		}
		results := map[int]detResult{
			1: {OpStart: 10, OpEnd: 100, RecapStart: 100, RecapEnd: 140, EdOffset: 1300, EdEnd: 1390, PreviewStart: 1390, PreviewEnd: 1420, Source: "animethemes", Confidence: 1},
		}
		rows := d.buildRows(7, results, existing)
		if len(rows) != 1 || rows[0].PreviewStart != 1390 || rows[0].PreviewEnd != 1420 {
			t.Fatalf("esperaba fila con Preview [1390, 1420], got %+v", rows)
		}
	})

	t.Run("no persiste si OP/ED/Source cambian o no hubo cambios en Recap/Preview", func(t *testing.T) {
		existing := map[int]models.EpisodeSkipTime{
			1: {MediaID: 7, EpisodeNumber: 1, Source: "animethemes", OpStart: 10, OpEnd: 100, RecapStart: 100, RecapEnd: 140, EdOffset: 1300, EdEnd: 1390, PreviewStart: 1390, PreviewEnd: 1420},
		}
		same := map[int]detResult{
			1: {OpStart: 10, OpEnd: 100, RecapStart: 100, RecapEnd: 140, EdOffset: 1300, EdEnd: 1390, PreviewStart: 1390, PreviewEnd: 1420, Source: "animethemes"},
		}
		if rows := d.buildRows(7, same, existing); len(rows) != 0 {
			t.Fatalf("no debería persistir sin cambios, got %+v", rows)
		}

		changedOp := map[int]detResult{
			1: {OpStart: 10, OpEnd: 102, RecapStart: 102, RecapEnd: 145, EdOffset: 1300, EdEnd: 1390, Source: "animethemes"},
		}
		if rows := d.buildRows(7, changedOp, existing); len(rows) != 0 {
			t.Fatalf("no debería persistir si cambió OP/ED, got %+v", rows)
		}

		changedSource := map[int]detResult{
			1: {OpStart: 10, OpEnd: 100, RecapStart: 100, RecapEnd: 145, EdOffset: 1300, EdEnd: 1390, Source: "subtitle"},
		}
		if rows := d.buildRows(7, changedSource, existing); len(rows) != 0 {
			t.Fatalf("no debería persistir si cambió Source, got %+v", rows)
		}
	})
}

func waitForTestMigrations(t *testing.T, database *db.Database) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if done, _ := database.MigrationStatus(); done {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestLoadEpisodes_DefersFFprobeUsesMediaInfoCacheAndPersistsProbe(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "defer_probe_test", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()
	waitForTestMigrations(t, database)

	cacheDir := t.TempDir()
	cacher, err := filecache.NewCacher(cacheDir)
	if err != nil {
		t.Fatalf("NewCacher: %v", err)
	}

	ep1Path := "gdrive://FILE_CACHED/Series/ep01.mkv"
	ep2Path := "gdrive://FILE_UNPROBED/Series/ep02.mkv"
	lfs := []*dto.LocalFile{
		{
			Path:        ep1Path,
			Name:        "ep01.mkv",
			MediaID:     500,
			FileSize:    1000,
			FileModTime: 1700000000,
			Metadata:    &dto.LocalFileMetadata{Episode: 1, Episodes: []int{1}, Type: dto.LocalFileTypeMain},
		},
		{
			Path:        ep2Path,
			Name:        "ep02.mkv",
			MediaID:     500,
			FileSize:    2000,
			FileModTime: 1700000001,
			Metadata:    &dto.LocalFileMetadata{Episode: 2, Episodes: []int{2}, Type: dto.LocalFileTypeMain},
		},
	}
	if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
		t.Fatalf("upsert local files: %v", err)
	}

	// Pre-populate mediastream_mediainfo cache for ep1 using a loopback URL with an ephemeral internal token.
	loopbackEp1 := "http://127.0.0.1:43212/api/v1/drive/play?ext=.mkv&fileId=FILE_CACHED&internal=EPHEMERAL_TOKEN_XYZ"
	hashEp1, err := videofile.GetHashFromPath(loopbackEp1)
	if err != nil {
		t.Fatalf("GetHashFromPath: %v", err)
	}
	langSpa := "spa"
	langJpn := "jpn"
	cachedMI := &videofile.MediaInfo{
		Duration: 1412.5,
		Audios: []videofile.Audio{
			{Index: 0, Language: &langSpa},
			{Index: 1, Language: &langJpn},
		},
	}
	if err := cacher.Set(filecache.NewBucket(videofile.MediaInfoBucketName, 24*time.Hour), hashEp1, cachedMI); err != nil {
		t.Fatalf("cacher.Set: %v", err)
	}

	var probeCalls atomic.Int32
	d := New(database, logger, nil, cacheDir, "ffmpeg", "ffprobe", nil, cacher)
	d.SetInputResolver(func(p string) string {
		if p == ep2Path {
			return "http://127.0.0.1:43212/api/v1/drive/play?ext=.mkv&fileId=FILE_UNPROBED&internal=TOK2"
		}
		return p
	})
	d.probeFunc = func(_ context.Context, _, input string) (*ffprobe.ProbeData, error) {
		probeCalls.Add(1)
		return &ffprobe.ProbeData{
			Format: &ffprobe.Format{DurationSeconds: 1388.5, FormatName: "matroska,webm"},
			Streams: []*ffprobe.Stream{
				{CodecType: "video", CodecName: "h264", Width: 1920, Height: 1080},
				{CodecType: "audio", CodecName: "aac", Tags: ffprobe.StreamTags{Language: "spa"}},
				{CodecType: "audio", CodecName: "aac", Tags: ffprobe.StreamTags{Language: "jpn"}},
			},
		}, nil
	}

	// Paso 1 loadEpisodes MUST NOT invoke ffprobe at all!
	eps, _, err := d.loadEpisodes(context.Background(), 500)
	if err != nil {
		t.Fatalf("loadEpisodes: %v", err)
	}
	if probeCalls.Load() != 0 {
		t.Fatalf("loadEpisodes called ffprobe %d times, want 0 (must be deferred to Paso 2)", probeCalls.Load())
	}
	if len(eps) != 2 {
		t.Fatalf("len(eps) = %d, want 2", len(eps))
	}
	// ep1 must have resolved duration and jpn audio index=1 directly from mediastream_mediainfo cache!
	if eps[0].Duration != 1412.5 || eps[0].AudioIdx != 1 || !eps[0].HasDuration || !eps[0].HasAudioInfo {
		t.Fatalf("ep1 = %+v, want Duration=1412.5 AudioIdx=1 HasDuration=true HasAudioInfo=true", eps[0])
	}
	// ep2 has neither TechnicalInfo nor cache -> still unprobed until Paso 2!
	if eps[1].HasDuration || eps[1].HasAudioInfo {
		t.Fatalf("ep2 should remain unprobed after loadEpisodes, got %+v", eps[1])
	}

	// Paso 2 ensureAudioProbed ONLY probes targeted episodes (ep2), skipping already-cached ep1.
	d.ensureAudioProbed(context.Background(), eps, map[int]bool{1: true, 2: true})
	if probeCalls.Load() != 1 {
		t.Fatalf("ensureAudioProbed called ffprobe %d times, want 1 (only ep2)", probeCalls.Load())
	}
	if eps[1].Duration != 1388.5 || eps[1].AudioIdx != 1 || !eps[1].HasDuration || !eps[1].HasAudioInfo {
		t.Fatalf("ep2 after lazy probe = %+v, want Duration=1388.5 AudioIdx=1", eps[1])
	}

	// Verify TechnicalInfo was safely persisted back to local_file in DB.
	persisted, err := db.GetLocalFilesByMediaIDRelational(database, 500)
	if err != nil {
		t.Fatalf("GetLocalFilesByMediaIDRelational: %v", err)
	}
	var ep2LF *dto.LocalFile
	for _, lf := range persisted {
		if lf.Path == ep2Path {
			ep2LF = lf
		}
	}
	if ep2LF == nil || ep2LF.TechnicalInfo == nil {
		t.Fatalf("expected TechnicalInfo persisted for ep2, got %+v", ep2LF)
	}
	if !approx(ep2LF.TechnicalInfo.Duration.Seconds(), 1388.5, 0.01) || len(ep2LF.TechnicalInfo.AudioStreams) != 2 || !ep2LF.TechnicalInfo.ProbeVerified {
		t.Fatalf("persisted TechnicalInfo = %+v, want dur=1388.5, 2 audio streams, ProbeVerified=true", ep2LF.TechnicalInfo)
	}
}

func TestSelectEpisodesForSubtitleDiag_BoundedSamplePerSaga(t *testing.T) {
	var eps []episodeFile
	// Saga A: 10 completed + 1 active (ep 11) -> should select ep 11 + 4 sampled completed = 5.
	for i := 1; i <= 11; i++ {
		eps = append(eps, episodeFile{EpisodeNumber: i, SagaKey: "saga-a"})
	}
	// Saga B: 5 completed + 0 active -> should select 0.
	for i := 12; i <= 16; i++ {
		eps = append(eps, episodeFile{EpisodeNumber: i, SagaKey: "saga-b"})
	}

	got := selectEpisodesForSubtitleDiag(eps, map[int]bool{11: true})
	if len(got) != 5 {
		t.Fatalf("selected %d episodes (%+v), want 5 (1 active + 4 sampled in saga-a, 0 in saga-b)", len(got), got)
	}
	for _, ep := range got {
		if ep.SagaKey == "saga-b" {
			t.Errorf("completed saga-b should be skipped completely, got ep %d", ep.EpisodeNumber)
		}
	}
}

func TestDiagnoseEpisodesWithContext_DiskCachesSubtitles(t *testing.T) {
	cacheDir := t.TempDir()
	logger := zerolog.Nop()
	d := &Detector{logger: &logger, cacheDir: cacheDir}

	epPath := "gdrive://SUBCACHE1/Series/ep01.mkv"
	extDir := extsubs.Dir(cacheDir, epPath)
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	assContent := "[Script Info]\nTitle: Test\n\n[Events]\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 0,0:00:05.00,0:01:35.00,OP,,0,0,0,,{\\k30}Opening song lyric\n" +
		"Dialogue: 0,0:22:30.00,0:23:55.00,ED,,0,0,0,,{\\k30}Ending song lyric\n"
	subFile := filepath.Join(extDir, "0.spa.ass")
	if err := os.WriteFile(subFile, []byte(assContent), 0o644); err != nil {
		t.Fatal(err)
	}

	ep := episodeFile{Path: epPath, EpisodeNumber: 1, Duration: 1440, FileSize: 555, FileModTime: 12345}

	// First run parses and writes cache under d.cacheDir/skipdetect/subs/.
	diags1, evs1, _ := d.diagnoseEpisodesWithContext(context.Background(), []episodeFile{ep})
	if len(evs1[1]) != 2 || diags1[1].Op == nil {
		t.Fatalf("first run failed: evs=%d diag=%+v", len(evs1[1]), diags1[1])
	}

	entries, err := os.ReadDir(filepath.Join(cacheDir, "skipdetect", "subs"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 cached subtitle json file under skipdetect/subs, got entries=%d err=%v", len(entries), err)
	}

	// Remove original subtitle file and verify second run serves directly from disk cache!
	if err := os.Remove(subFile); err != nil {
		t.Fatal(err)
	}
	diags2, evs2, _ := d.diagnoseEpisodesWithContext(context.Background(), []episodeFile{ep})
	if len(evs2[1]) != 2 || diags2[1].Op == nil || diags2[1].Ed == nil {
		t.Fatalf("second run did not hit disk subtitle cache: evs=%d diag=%+v", len(evs2[1]), diags2[1])
	}
}

func TestScanSeries_TimeoutPersistsPartialProgressAndReturnsCtxErr(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "timeout_partial_test", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()
	waitForTestMigrations(t, database)

	cacheDir := t.TempDir()
	ep1Path := "gdrive://TIMEOUT1/Series/ep01.mkv"
	ep2Path := "gdrive://TIMEOUT2/Series/ep02.mkv"
	lfs := []*dto.LocalFile{
		{
			Path:     ep1Path,
			Name:     "ep01.mkv",
			MediaID:  701,
			Metadata: &dto.LocalFileMetadata{Episode: 1, Episodes: []int{1}, Type: dto.LocalFileTypeMain},
			TechnicalInfo: &dto.FileTechnicalInfo{
				Duration: 1440 * time.Second,
			},
		},
		{
			Path:     ep2Path,
			Name:     "ep02.mkv",
			MediaID:  701,
			Metadata: &dto.LocalFileMetadata{Episode: 2, Episodes: []int{2}, Type: dto.LocalFileTypeMain},
			TechnicalInfo: &dto.FileTechnicalInfo{
				Duration: 1440 * time.Second,
			},
		},
	}
	if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
		t.Fatalf("upsert local files: %v", err)
	}

	// ep1 has complete high-conf OP+ED subs in extsubs.
	extDir1 := extsubs.Dir(cacheDir, ep1Path)
	if err := os.MkdirAll(extDir1, 0o755); err != nil {
		t.Fatal(err)
	}
	ass1 := "[Script Info]\nTitle: Test\n\n[Events]\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 0,0:00:05.00,0:01:35.00,OP,,0,0,0,,{\\k30}Opening song\n" +
		"Dialogue: 0,0:22:30.00,0:23:55.00,ED,,0,0,0,,{\\k30}Ending song\n"
	if err := os.WriteFile(filepath.Join(extDir1, "0.spa.ass"), []byte(ass1), 0o644); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	d := New(database, logger, nil, cacheDir, "ffmpeg", "ffprobe", nil, nil)
	// When ep2 attempts to open Drive MKV, cancel ctx to simulate hitting the 30-min deadline mid-Paso 1.
	d.SetMKVSourceOpener(func(_ context.Context, path string) (mkvsubs.Source, io.Closer, error) {
		if path == ep2Path {
			cancel()
			return nil, nil, context.DeadlineExceeded
		}
		return nil, nil, errors.New("not found")
	})

	scanErr := d.ScanSeries(ctx, 701)
	if !errors.Is(scanErr, context.Canceled) {
		t.Fatalf("ScanSeries err = %v, want context.Canceled", scanErr)
	}

	// Partial progress for ep1 MUST have been persisted to DB despite ctx cancellation!
	var saved []models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ?", 701).Find(&saved).Error; err != nil {
		t.Fatalf("query saved rows: %v", err)
	}
	if len(saved) != 1 || saved[0].EpisodeNumber != 1 || saved[0].OpEnd <= 0 || saved[0].EdOffset <= 0 {
		t.Fatalf("expected ep1 partial progress persisted, got %+v", saved)
	}
}

func TestScanSeries_AniskipSupersededByHighConfSubtitlesAndRepairsPreview(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "aniskip_enrich_test", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()
	waitForTestMigrations(t, database)

	cacheDir := t.TempDir()
	seedStubFpcalc(t, cacheDir)

	ep1Path := "gdrive://ANI1/Series/ep01.mkv"
	ep2Path := "gdrive://ANI2/Series/ep02.mkv"
	lfs := []*dto.LocalFile{
		{
			Path:          ep1Path,
			Name:          "ep01.mkv",
			MediaID:       801,
			Metadata:      &dto.LocalFileMetadata{Episode: 1, Episodes: []int{1}, Type: dto.LocalFileTypeMain},
			TechnicalInfo: &dto.FileTechnicalInfo{Duration: 1440 * time.Second},
		},
		{
			Path:          ep2Path,
			Name:          "ep02.mkv",
			MediaID:       801,
			Metadata:      &dto.LocalFileMetadata{Episode: 2, Episodes: []int{2}, Type: dto.LocalFileTypeMain},
			TechnicalInfo: &dto.FileTechnicalInfo{Duration: time.Duration(1281.3 * float64(time.Second))}, // Kai E013 duration
		},
	}
	if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
		t.Fatalf("upsert local files: %v", err)
	}

	// Seed existing aniskip rows:
	// ep1: shifted OP [10, 100] (+10s vs real file [0, 90]), missing ED (EdOffset=0)
	// ep2: aligned OP [5, 95] (within 6s of sub [0, 90]), invalid past-EOF ED [1291, 1366] on 1281.3s file + conflicting preview
	existingRows := []models.EpisodeSkipTime{
		{MediaID: 801, EpisodeNumber: 1, OpStart: 10, OpEnd: 100, EdOffset: 0, EdEnd: 0, Source: "aniskip", Confidence: 0.9},
		{MediaID: 801, EpisodeNumber: 2, OpStart: 5, OpEnd: 95, EdOffset: 1291, EdEnd: 1366, PreviewStart: 1200, PreviewEnd: 1220, Source: "aniskip", Confidence: 0.9},
	}
	if err := database.Gorm().Create(&existingRows).Error; err != nil {
		t.Fatalf("seed aniskip: %v", err)
	}

	// Write high-conf subtitle files (ASS karaoke OP+ED).
	writeSub := func(p, content string) {
		dir := extsubs.Dir(cacheDir, p)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "0.spa.ass"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeSub(ep1Path, "[Script Info]\nTitle: Ep1\n\n[Events]\n"+
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"+
		"Dialogue: 0,0:00:00.00,0:01:30.00,OP,,0,0,0,,{\\k30}Sub OP supersedes shifted aniskip OP\n"+
		"Dialogue: 0,0:22:30.00,0:23:45.00,ED,,0,0,0,,{\\k30}Sub ED fills missing aniskip ED\n")
	writeSub(ep2Path, "[Script Info]\nTitle: Ep2\n\n[Events]\n"+
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"+
		"Dialogue: 0,0:00:00.00,0:01:30.00,OP,,0,0,0,,{\\k30}Sub OP within 6s of aniskip OP\n"+
		"Dialogue: 0,0:19:40.00,0:20:50.00,ED,,0,0,0,,{\\k30}Sub ED repairs past-EOF Kai ED\n"+
		"Dialogue: 0,0:20:55.00,0:21:18.00,Preview,,0,0,0,,¡Hola, soy Goku! ¡No te lo pierdas!\n")

	d := New(database, logger, nil, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
	if err := d.ScanSeries(context.Background(), 801); err != nil {
		t.Fatalf("ScanSeries: %v", err)
	}

	var rows []models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ?", 801).Order("episode_number").Find(&rows).Error; err != nil {
		t.Fatalf("query rows: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2", len(rows))
	}
	// ep1: shifted aniskip OP [10,100] superseded by high-conf subtitle [0,90], ED filled [1350,1440], source upgraded to subtitle.
	if rows[0].OpStart != 0 || rows[0].OpEnd != 90 {
		t.Errorf("ep1 OP = [%.1f, %.1f], want [0, 90] (superseded shifted aniskip)", rows[0].OpStart, rows[0].OpEnd)
	}
	if rows[0].EdOffset != 1350 || rows[0].EdEnd != 1440 {
		t.Errorf("ep1 ED = [%.1f, %.1f], want [1350, 1440] (filled from subtitle)", rows[0].EdOffset, rows[0].EdEnd)
	}
	if rows[0].Source != "subtitle" {
		t.Errorf("ep1 Source = %q, want subtitle", rows[0].Source)
	}
	// ep2: aligned OP [5,95] preserved, past-EOF ED replaced by [1180,1250], source upgraded to subtitle, conflicting preview re-detected to [1255,1278].
	if rows[1].OpStart != 5 || rows[1].OpEnd != 95 {
		t.Errorf("ep2 OP = [%.1f, %.1f], want [5, 95] (aligned OP preserved)", rows[1].OpStart, rows[1].OpEnd)
	}
	if rows[1].EdOffset != 1180 || rows[1].EdEnd != 1250 {
		t.Errorf("ep2 ED = [%.1f, %.1f], want [1180, 1250] (repaired from subtitle)", rows[1].EdOffset, rows[1].EdEnd)
	}
	if rows[1].Source != "subtitle" {
		t.Errorf("ep2 Source = %q, want subtitle", rows[1].Source)
	}
	if rows[1].PreviewStart < rows[1].EdEnd-2.0 {
		t.Errorf("ep2 Preview [%.1f, %.1f] conflicts with ED end %.1f", rows[1].PreviewStart, rows[1].PreviewEnd, rows[1].EdEnd)
	}
	if rows[1].PreviewStart != 1255 || rows[1].PreviewEnd != 1278 {
		t.Errorf("ep2 Preview = [%.1f, %.1f], want [1255, 1278] (re-detected after EdEnd)", rows[1].PreviewStart, rows[1].PreviewEnd)
	}
}

func TestBuildRows_DropsPreviewBeforeEdEndAndSkipsInvalidAniskipEd(t *testing.T) {
	d := &Detector{}

	// GT E015/17/24/28/51 scenario: Preview < EdEnd must NEVER be saved.
	rows := d.buildRows(7, map[int]detResult{
		15: {EdOffset: 1350.3, EdEnd: 1446.1, PreviewStart: 1311.2, PreviewEnd: 1335.6, Source: "fpcross", Confidence: 0.8},
	}, map[int]models.EpisodeSkipTime{})
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].PreviewStart != 0 || rows[0].PreviewEnd != 0 {
		t.Fatalf("conflicting Preview before EdEnd was saved: %+v", rows[0])
	}

	// Kai E013 scenario: animethemes matches OP only; buildRowsWithEpisodes must NOT copy corrupt past-EOF aniskip ED.
	epByNum := map[int]episodeFile{13: {EpisodeNumber: 13, Duration: 1281.3}}
	existing := map[int]models.EpisodeSkipTime{
		13: {MediaID: 61709, EpisodeNumber: 13, OpStart: 0, OpEnd: 90, EdOffset: 1291, EdEnd: 1366, Source: "aniskip"},
	}
	rowsKai := d.buildRowsWithEpisodes(61709, map[int]detResult{
		13: {OpStart: 2, OpEnd: 92, Source: "animethemes", Confidence: 0.99},
	}, existing, epByNum)
	if len(rowsKai) != 1 {
		t.Fatalf("rowsKai = %d, want 1", len(rowsKai))
	}
	if rowsKai[0].EdOffset != 0 || rowsKai[0].EdEnd != 0 {
		t.Fatalf("corrupt past-EOF aniskip ED should not be copied into animethemes row: %+v", rowsKai[0])
	}
}

func TestMatchCrossEpisodeNeighbors_FallsBackAcrossSagaBoundary(t *testing.T) {
	rng := rand.New(rand.NewSource(41))

	// GT E041 scenario:
	// E039, E040 (saga "baby"): OP1 + ED2
	// E041 (saga "super-17"):   OP1 + ED2  <-- sits on saga boundary!
	// E042, E043 (saga "super-17"): OP1 + ED3
	op1 := randFP(rng, 700) // ~86s
	ed2 := randFP(rng, 680) // ~84s
	ed3 := randFP(rng, 680) // ~84s

	dur := 1470.0
	makeIntro := func(op []int) []int { return embed(rng, op, 40, 1200) }
	makeOutro := func(ed []int) []int { return embed(rng, ed, 1200, 300) }

	byNum := map[int]episodeFile{
		39: {EpisodeNumber: 39, SagaKey: "baby", Duration: dur},
		40: {EpisodeNumber: 40, SagaKey: "baby", Duration: dur},
		41: {EpisodeNumber: 41, SagaKey: "super-17", Duration: dur},
		42: {EpisodeNumber: 42, SagaKey: "super-17", Duration: dur},
		43: {EpisodeNumber: 43, SagaKey: "super-17", Duration: dur},
	}
	fps := map[int]*epFingerprint{
		39: {introFP: makeIntro(op1), outroFP: makeOutro(ed2), duration: dur},
		40: {introFP: makeIntro(op1), outroFP: makeOutro(ed2), duration: dur},
		41: {introFP: makeIntro(op1), outroFP: makeOutro(ed2), duration: dur},
		42: {introFP: makeIntro(op1), outroFP: makeOutro(ed3), duration: dur},
		43: {introFP: makeIntro(op1), outroFP: makeOutro(ed3), duration: dur},
	}

	got, ok := matchCrossEpisodeNeighbors(41, byNum, fps)
	if !ok {
		t.Fatal("expected matchCrossEpisodeNeighbors(41) to match OP and cross-saga ED2")
	}
	if got.OpEnd <= 0 {
		t.Fatalf("expected same-saga OP match for E041, got %+v", got)
	}
	if got.EdOffset <= 0 || got.EdEnd <= got.EdOffset {
		t.Fatalf("expected cross-saga fallback ED2 match for E041 from E039/E040, got %+v", got)
	}
	if got.Source != "fpcross" {
		t.Fatalf("Source = %q, want fpcross", got.Source)
	}

	// Verify E042 (which matches same-saga E043 on ED3) still matches ED3 without needing cross-saga fallback.
	got42, ok42 := matchCrossEpisodeNeighbors(42, byNum, fps)
	if !ok42 || got42.EdOffset <= 0 || got42.OpEnd <= 0 {
		t.Fatalf("expected same-saga match for E042, got %+v (ok=%v)", got42, ok42)
	}
	_ = fmt.Sprint(got42)
}

func seedStubFpcalc(t *testing.T, cacheDir string) {
	t.Helper()
	binDir := filepath.Join(cacheDir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fpName := "fpcalc"
	if runtime.GOOS == "windows" {
		fpName = "fpcalc.exe"
	}
	if err := os.WriteFile(filepath.Join(binDir, fpName), []byte("stub"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestScanSeries_LowConfDialogueGapPersistedAsHeuristic(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "low_conf_heuristic_test", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()
	waitForTestMigrations(t, database)

	cacheDir := t.TempDir()
	seedStubFpcalc(t, cacheDir)

	ep1Path := filepath.Join(t.TempDir(), "ep01.mkv")
	ep2Path := filepath.Join(t.TempDir(), "ep02.mkv")
	ep3Path := filepath.Join(t.TempDir(), "ep03.mkv")
	for _, p := range []string{ep1Path, ep2Path, ep3Path} {
		if err := os.WriteFile(p, []byte("fake"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writeSub := func(p, content string) {
		dir := extsubs.Dir(cacheDir, p)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "0.spa.ass"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// ep1: ONLY dialogue_gap OP (0..90, conf 0.55) -> no Recap/Preview/high-conf -> source="heuristic"
	writeSub(ep1Path, "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"+
		"Dialogue: 0,0:01:30.00,0:01:35.00,Default,,0,0,0,,Arranca la historia de hoy.\n"+
		"Dialogue: 0,0:05:00.00,0:05:05.00,Default,,0,0,0,,Seguimos hablando.\n")

	// ep2: dialogue_gap OP (0..90, conf 0.55) + dialogue_gap_before_preview ED (1319..1409, conf 0.70) + Preview -> source="heuristic"
	writeSub(ep2Path, "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"+
		"Dialogue: 0,0:01:30.00,0:01:35.00,Default,,0,0,0,,Diálogo inicial dos.\n"+
		"Dialogue: 0,0:21:55.00,0:21:59.00,Default,,0,0,0,,Continuará...\n"+
		"Dialogue: 0,0:23:29.00,0:23:55.00,Preview,,0,0,0,,En el próximo episodio: ¡Sigue!\n")

	// ep3: high-conf karaoke OP (0..90, conf 0.85) + low-conf dialogue_gap_before_preview ED -> source="subtitle"
	writeSub(ep3Path, "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"+
		"Dialogue: 0,0:00:00.00,0:00:45.00,OP,,0,0,0,,{\\k20}Opening verso uno\n"+
		"Dialogue: 0,0:00:46.00,0:01:30.00,OP,,0,0,0,,{\\k20}Opening verso dos\n"+
		"Dialogue: 0,0:21:55.00,0:21:59.00,Default,,0,0,0,,Continuará...\n"+
		"Dialogue: 0,0:23:29.00,0:23:55.00,Preview,,0,0,0,,En el próximo episodio: ¡Final!\n")

	lfs := []*dto.LocalFile{
		{Path: ep1Path, Name: "ep01.mkv", MediaID: 910, Metadata: &dto.LocalFileMetadata{Episode: 1, Episodes: []int{1}, Type: dto.LocalFileTypeMain}, TechnicalInfo: &dto.FileTechnicalInfo{Duration: 1440 * time.Second}},
		{Path: ep2Path, Name: "ep02.mkv", MediaID: 910, Metadata: &dto.LocalFileMetadata{Episode: 2, Episodes: []int{2}, Type: dto.LocalFileTypeMain}, TechnicalInfo: &dto.FileTechnicalInfo{Duration: 1440 * time.Second}},
		{Path: ep3Path, Name: "ep03.mkv", MediaID: 910, Metadata: &dto.LocalFileMetadata{Episode: 3, Episodes: []int{3}, Type: dto.LocalFileTypeMain}, TechnicalInfo: &dto.FileTechnicalInfo{Duration: 1440 * time.Second}},
	}
	if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
		t.Fatalf("upsert local files: %v", err)
	}

	d := New(database, logger, nil, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
	if err := d.ScanSeries(context.Background(), 910); err != nil {
		t.Fatalf("ScanSeries: %v", err)
	}

	var rows []models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ?", 910).Order("episode_number").Find(&rows).Error; err != nil {
		t.Fatalf("query rows: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
	if rows[0].Source != "heuristic" || rows[0].OpEnd != 90 || rows[0].Confidence >= subHighConfThreshold {
		t.Errorf("ep1 = %+v, want Source=heuristic OpEnd=90 Confidence<%.2f", rows[0], subHighConfThreshold)
	}
	if rows[1].Source != "heuristic" || rows[1].OpEnd != 90 || rows[1].EdOffset != 1319 || rows[1].Confidence >= subHighConfThreshold {
		t.Errorf("ep2 = %+v, want Source=heuristic OpEnd=90 EdOffset=1319 Confidence<%.2f", rows[1], subHighConfThreshold)
	}
	if rows[2].Source != "subtitle" || rows[2].OpEnd != 90 || rows[2].Confidence < subHighConfThreshold {
		t.Errorf("ep3 = %+v, want Source=subtitle OpEnd=90 Confidence>=%.2f", rows[2], subHighConfThreshold)
	}
}

func TestEnsureAudioProbed_SkipsFFprobeWhenCachedFingerprintExists(t *testing.T) {
	cacheDir := t.TempDir()
	logger := zerolog.Nop()

	ep1Path := "gdrive://DB_CACHED_FP_1/Series/ep01.mkv"
	ep2Path := "gdrive://DBZ_CACHED_FP_AIDX1/Series/ep02.mkv"
	ep3Path := "gdrive://MULTI_CACHED_FP_AIDX2/Series/ep03.mkv"
	ep4Path := "gdrive://DB_UNCACHED_FP_4/Series/ep04.mkv"
	const dur = 1470.0
	chunk := chunkLenFor(dur)

	seedFP := func(p string, audioIdx int) {
		t.Helper()
		key, err := ComputeFingerprintCacheKey(p, 0, chunk, audioIdx)
		if err != nil {
			t.Fatalf("ComputeFingerprintCacheKey(%s, %d): %v", p, audioIdx, err)
		}
		if err := PutCachedFingerprint(cacheDir, key, &CachedFingerprint{Duration: chunk, Fingerprint: []int{11, 22, 33}}); err != nil {
			t.Fatalf("PutCachedFingerprint: %v", err)
		}
	}
	seedFP(ep1Path, 0) // single-audio DB
	seedFP(ep2Path, 1) // dual-audio DBZ (0=Latino, 1=Japanese)
	seedFP(ep3Path, 2) // triple-audio

	var probeCalls atomic.Int32
	d := &Detector{
		logger:   &logger,
		cacheDir: cacheDir,
		probeFunc: func(_ context.Context, _, input string) (*ffprobe.ProbeData, error) {
			probeCalls.Add(1)
			return &ffprobe.ProbeData{
				Format: &ffprobe.Format{DurationSeconds: dur},
				Streams: []*ffprobe.Stream{
					{CodecType: "audio", Tags: ffprobe.StreamTags{Language: "spa"}},
					{CodecType: "audio", Tags: ffprobe.StreamTags{Language: "jpn"}},
				},
			}, nil
		},
	}

	eps := []episodeFile{
		{Path: ep1Path, EpisodeNumber: 1, Duration: dur, HasDuration: true, AudioIdx: -1, HasAudioInfo: false},
		{Path: ep2Path, EpisodeNumber: 2, Duration: dur, HasDuration: true, AudioIdx: -1, HasAudioInfo: false},
		{Path: ep3Path, EpisodeNumber: 3, Duration: dur, HasDuration: true, AudioIdx: -1, HasAudioInfo: false},
		{Path: ep4Path, EpisodeNumber: 4, Duration: dur, HasDuration: true, AudioIdx: -1, HasAudioInfo: false},
	}
	d.ensureAudioProbed(context.Background(), eps, map[int]bool{1: true, 2: true, 3: true, 4: true})

	if probeCalls.Load() != 1 {
		t.Fatalf("probeCalls = %d, want 1 (ep1/ep2/ep3 had cached OP fingerprints at audioIdx 0/1/2 and must skip ffprobe)", probeCalls.Load())
	}
	if eps[0].AudioIdx != 0 || !eps[0].HasAudioInfo {
		t.Fatalf("ep1 = %+v, want AudioIdx=0 HasAudioInfo=true from cached fp", eps[0])
	}
	if eps[1].AudioIdx != 1 || !eps[1].HasAudioInfo {
		t.Fatalf("ep2 = %+v, want AudioIdx=1 HasAudioInfo=true from cached fp", eps[1])
	}
	if eps[2].AudioIdx != 2 || !eps[2].HasAudioInfo {
		t.Fatalf("ep3 = %+v, want AudioIdx=2 HasAudioInfo=true from cached fp", eps[2])
	}
	if eps[3].AudioIdx != 1 || !eps[3].HasAudioInfo {
		t.Fatalf("ep4 = %+v, want AudioIdx=1 HasAudioInfo=true from ffprobe", eps[3])
	}
}

func TestScanSeries_DrivePaso1EarlyStopAndSubBudgetPreserveOuterCtxForPaso2(t *testing.T) {
	seedCachedCrossFPs := func(t *testing.T, cacheDir string, paths []string, dur float64) {
		t.Helper()
		rng := rand.New(rand.NewSource(123))
		op := randFP(rng, 850) // ~105s
		ed := randFP(rng, 750) // ~93s
		chunk := chunkLenFor(dur)
		for _, p := range paths {
			introFP := embed(rng, op, 0, 1500)
			outroFP := embed(rng, ed, 1200, 300)
			kIn, err := ComputeFingerprintCacheKey(p, 0, chunk, 0)
			if err != nil {
				t.Fatal(err)
			}
			if err := PutCachedFingerprint(cacheDir, kIn, &CachedFingerprint{Duration: chunk, Fingerprint: introFP}); err != nil {
				t.Fatal(err)
			}
			kOut, err := ComputeFingerprintCacheKey(p, dur-chunk, chunk, 0)
			if err != nil {
				t.Fatal(err)
			}
			if err := PutCachedFingerprint(cacheDir, kOut, &CachedFingerprint{Duration: chunk, Fingerprint: outroFP}); err != nil {
				t.Fatal(err)
			}
		}
	}

	t.Run("EarlyStopAfter12NoLyricDriveEpsRunsPaso2", func(t *testing.T) {
		logger := util.NewLogger()
		database, err := db.NewDatabase(context.Background(), t.TempDir(), "drive_early_stop_test", logger)
		if err != nil {
			t.Fatalf("NewDatabase: %v", err)
		}
		defer database.Close()
		waitForTestMigrations(t, database)

		cacheDir := t.TempDir()
		seedStubFpcalc(t, cacheDir)

		const numEps = 16
		const dur = 1470.0
		paths := make([]string, numEps)
		lfs := make([]*dto.LocalFile, numEps)
		for i := 0; i < numEps; i++ {
			p := fmt.Sprintf("gdrive://DB_EARLY_%02d/Series/ep%02d.mkv", i+1, i+1)
			paths[i] = p
			lfs[i] = &dto.LocalFile{
				Path:          p,
				Name:          fmt.Sprintf("ep%02d.mkv", i+1),
				MediaID:       920,
				Metadata:      &dto.LocalFileMetadata{Episode: i + 1, Episodes: []int{i + 1}, Type: dto.LocalFileTypeMain},
				TechnicalInfo: &dto.FileTechnicalInfo{Duration: time.Duration(dur) * time.Second},
			}
		}
		if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
			t.Fatalf("upsert local files: %v", err)
		}
		seedCachedCrossFPs(t, cacheDir, paths, dur)

		// Synthetic MKV with dialogue-only ASS (no OP/ED lyrics; first dialogue at 135s like DB).
		synth := mkvtest.BuildSynth(mkvtest.SynthOptions{
			Secs:             160,
			VideoBytesPerSec: 16 << 10,
			SubtitleCues:     true,
			Tracks: []mkvtest.SynthTrack{
				{Kind: mkvtest.KindVideo},
				{Kind: mkvtest.KindAudio},
				{Kind: mkvtest.KindASS, Lang: "spa", Name: "Castellano", Events: []mkvtest.Event{
					{StartMs: 135_000, EndMs: 140_000, Style: "Default", Text: "Diálogo único sin letras de opening."},
					{StartMs: 145_000, EndMs: 150_000, Style: "Default", Text: "Continúa la aventura de hoy."},
				}},
			},
		})

		var mkvOpens atomic.Int32
		var probeCalls atomic.Int32
		d := New(database, logger, nil, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
		d.probeFunc = func(_ context.Context, _, _ string) (*ffprobe.ProbeData, error) {
			probeCalls.Add(1)
			return nil, errors.New("should not probe when cached fps exist")
		}
		d.SetMKVSourceOpener(func(_ context.Context, _ string) (mkvsubs.Source, io.Closer, error) {
			mkvOpens.Add(1)
			return mkvsubs.BytesSource(synth.Bytes), nil, nil
		})

		if err := d.ScanSeries(context.Background(), 920); err != nil {
			t.Fatalf("ScanSeries: %v", err)
		}

		if opens := mkvOpens.Load(); opens > paso1DriveEarlyStopMinEps {
			t.Fatalf("mkvOpens = %d, want <= %d (early-stop should halt remote Drive downloads after %d no-lyric eps)", opens, paso1DriveEarlyStopMinEps, paso1DriveEarlyStopMinEps)
		}
		if probeCalls.Load() != 0 {
			t.Fatalf("probeCalls = %d, want 0 (cached fps should bypass Drive ffprobe)", probeCalls.Load())
		}

		var rows []models.EpisodeSkipTime
		if err := database.Gorm().Where("media_id = ?", 920).Order("episode_number").Find(&rows).Error; err != nil {
			t.Fatalf("query rows: %v", err)
		}
		if len(rows) != numEps {
			t.Fatalf("saved rows = %d, want %d (Paso 2 crossepisode must detect all eps)", len(rows), numEps)
		}
		for _, r := range rows {
			if r.Source != "fpcross" || r.OpEnd <= 0 || r.EdOffset <= 0 {
				t.Errorf("ep %d = %+v, want fpcross with OP and ED", r.EpisodeNumber, r)
			}
		}
	})

	t.Run("SubBudgetLeavesOuterCtxAliveForPaso2", func(t *testing.T) {
		logger := util.NewLogger()
		database, err := db.NewDatabase(context.Background(), t.TempDir(), "drive_sub_budget_test", logger)
		if err != nil {
			t.Fatalf("NewDatabase: %v", err)
		}
		defer database.Close()
		waitForTestMigrations(t, database)

		cacheDir := t.TempDir()
		seedStubFpcalc(t, cacheDir)

		const numEps = 6
		const dur = 1470.0
		paths := make([]string, numEps)
		lfs := make([]*dto.LocalFile, numEps)
		for i := 0; i < numEps; i++ {
			p := fmt.Sprintf("gdrive://DB_BUDGET_%02d/Series/ep%02d.mkv", i+1, i+1)
			paths[i] = p
			lfs[i] = &dto.LocalFile{
				Path:          p,
				Name:          fmt.Sprintf("ep%02d.mkv", i+1),
				MediaID:       921,
				Metadata:      &dto.LocalFileMetadata{Episode: i + 1, Episodes: []int{i + 1}, Type: dto.LocalFileTypeMain},
				TechnicalInfo: &dto.FileTechnicalInfo{Duration: time.Duration(dur) * time.Second},
			}
		}
		if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
			t.Fatalf("upsert local files: %v", err)
		}
		seedCachedCrossFPs(t, cacheDir, paths, dur)

		d := New(database, logger, nil, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
		// Simulate slow Drive MKV reads that block until Paso 1's sub-context expires.
		d.SetMKVSourceOpener(func(ctx context.Context, _ string) (mkvsubs.Source, io.Closer, error) {
			<-ctx.Done()
			return nil, nil, ctx.Err()
		})

		// Outer ctx has 1.2s deadline -> Paso 1 Drive sub-budget gets 40% (~480ms),
		// leaving ~720ms on outer ctx so Paso 2 crossepisode completes and persists rows.
		outerCtx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		defer cancel()

		if err := d.ScanSeries(outerCtx, 921); err != nil {
			t.Fatalf("ScanSeries returned error %v, want nil (outer ctx must stay alive for Paso 2)", err)
		}
		if outerCtx.Err() != nil {
			t.Fatalf("outerCtx expired prematurely: %v", outerCtx.Err())
		}

		var rows []models.EpisodeSkipTime
		if err := database.Gorm().Where("media_id = ?", 921).Order("episode_number").Find(&rows).Error; err != nil {
			t.Fatalf("query rows: %v", err)
		}
		if len(rows) != numEps {
			t.Fatalf("saved rows = %d, want %d from Paso 2 after Paso 1 sub-budget expired", len(rows), numEps)
		}
		for _, r := range rows {
			if r.Source != "fpcross" || r.OpEnd <= 0 || r.EdOffset <= 0 {
				t.Errorf("ep %d = %+v, want fpcross with OP and ED", r.EpisodeNumber, r)
			}
		}
	})
}

func TestMatchCrossEpisodeNeighbors_PrefersSimilarDurationNeighbors(t *testing.T) {
	rng := rand.New(rand.NewSource(88))

	// DBZ E006–E010 mixed-cut scenario:
	// - Full ED1 is ~94s (760 items * 0.1238s ≈ 94.1s), starting at 1352.5s in 1479s full cuts.
	// - Short cuts (1412s) truncate ED1 after ~57s (460 items * 0.1238s ≈ 56.9s), ending at 1409.5s.
	op1 := randFP(rng, 850) // ~105s
	fullEd := randFP(rng, 760)
	shortEd := fullEd[:460]

	fullDur := 1479.0
	shortDur := 1412.0
	chunk := 300.0
	// Offset inside 300s outro window so ED starts at ~1352.5s:
	// - Full cut (window starts at 1179s): 1352.5 - 1179 = 173.5s -> item 1401
	// - Short cut (window starts at 1112s): 1352.5 - 1112 = 240.5s -> item 1942
	fullPrefix := int((1352.5 - (fullDur - chunk)) / chromaprintHopSeconds)
	shortPrefix := int((1352.5 - (shortDur - chunk)) / chromaprintHopSeconds)

	makeIntro := func() []int { return embed(rng, op1, 0, 1500) }
	makeFullOutro := func() []int { return embed(rng, fullEd, fullPrefix, 240) }
	makeShortOutro := func() []int { return embed(rng, shortEd, shortPrefix, 25) }

	t.Run("FullCutPrefersFullCutNeighborOverShortCuts", func(t *testing.T) {
		byNum := map[int]episodeFile{
			6:  {EpisodeNumber: 6, SagaKey: "saiyan", Duration: fullDur},
			7:  {EpisodeNumber: 7, SagaKey: "saiyan", Duration: shortDur},
			8:  {EpisodeNumber: 8, SagaKey: "saiyan", Duration: fullDur},
			9:  {EpisodeNumber: 9, SagaKey: "saiyan", Duration: shortDur},
			10: {EpisodeNumber: 10, SagaKey: "saiyan", Duration: shortDur},
		}
		fps := map[int]*epFingerprint{
			6:  {introFP: makeIntro(), outroFP: makeFullOutro(), duration: fullDur},
			7:  {introFP: makeIntro(), outroFP: makeShortOutro(), duration: shortDur},
			8:  {introFP: makeIntro(), outroFP: makeFullOutro(), duration: fullDur},
			9:  {introFP: makeIntro(), outroFP: makeShortOutro(), duration: shortDur},
			10: {introFP: makeIntro(), outroFP: makeShortOutro(), duration: shortDur},
		}

		got, ok := matchCrossEpisodeNeighbors(8, byNum, fps)
		if !ok {
			t.Fatal("expected matchCrossEpisodeNeighbors(8) to succeed")
		}
		edLen := got.EdEnd - got.EdOffset
		if edLen < 85.0 {
			t.Fatalf("E008 ED = [%.1f, %.1f] (len=%.1fs), want full ~94s ED from E006 without truncation by 1412s neighbors", got.EdOffset, got.EdEnd, edLen)
		}
		if !approx(got.EdOffset, 1352.5, 2.0) {
			t.Errorf("E008 EdOffset = %.1f, want ~1352.5", got.EdOffset)
		}
	})

	t.Run("FallsBackToDifferentDurationWhenNoSimilarNeighborsExist", func(t *testing.T) {
		byNum := map[int]episodeFile{
			7: {EpisodeNumber: 7, SagaKey: "saiyan", Duration: shortDur},
			8: {EpisodeNumber: 8, SagaKey: "saiyan", Duration: fullDur},
			9: {EpisodeNumber: 9, SagaKey: "saiyan", Duration: shortDur},
		}
		fps := map[int]*epFingerprint{
			7: {introFP: makeIntro(), outroFP: makeShortOutro(), duration: shortDur},
			8: {introFP: makeIntro(), outroFP: makeFullOutro(), duration: fullDur},
			9: {introFP: makeIntro(), outroFP: makeShortOutro(), duration: shortDur},
		}

		got, ok := matchCrossEpisodeNeighbors(8, byNum, fps)
		if !ok || got.OpEnd <= 0 || got.EdOffset <= 0 {
			t.Fatalf("expected fallback match against different-duration neighbors, got %+v (ok=%v)", got, ok)
		}
	})
}

func TestScanSeries_AudioFpCrossSupersedesAniskipAndLateSubtitleEd(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "dbz_audio_refines_sub_and_aniskip", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()
	waitForTestMigrations(t, database)

	cacheDir := t.TempDir()
	seedStubFpcalc(t, cacheDir)

	const dur = 1480.0
	chunk := chunkLenFor(dur)

	ep1Path := "gdrive://DBZ_REF_1/DBZ/ep01.mkv"
	ep2Path := "gdrive://DBZ_REF_2/DBZ/ep02.mkv"
	ep3Path := "gdrive://DBZ_REF_3/DBZ/ep03.mkv"
	paths := []string{ep1Path, ep2Path, ep3Path}

	lfs := make([]*dto.LocalFile, len(paths))
	for i, p := range paths {
		lfs[i] = &dto.LocalFile{
			Path:          p,
			Name:          fmt.Sprintf("ep%02d.mkv", i+1),
			MediaID:       12971,
			Metadata:      &dto.LocalFileMetadata{Episode: i + 1, Episodes: []int{i + 1}, Type: dto.LocalFileTypeMain},
			TechnicalInfo: &dto.FileTechnicalInfo{Duration: time.Duration(dur) * time.Second},
		}
	}
	if err := db.UpsertLocalFileRelationalBatch(database, lfs); err != nil {
		t.Fatalf("upsert local files: %v", err)
	}

	// Seed ep2 with a DBZ E244-style late/bloated community aniskip row:
	// OP [0..176.7] (OP+Recap lumped), ED [1381.87..1479.87] (29s late, swallows preview).
	if err := database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID: 12971, EpisodeNumber: 2,
		OpStart: 0, OpEnd: 176.7, EdOffset: 1381.87, EdEnd: 1479.87,
		Source: "aniskip", Confidence: 0.9,
	}).Error; err != nil {
		t.Fatalf("seed aniskip: %v", err)
	}

	// Seed high-conf subtitles on ep1 and ep2:
	// - OP karaoke [0..105], Recap [105..170]
	// - ED lyrics start 13s LATE at 1365.5..1446.0 (DBZ ED1 instrumental intro!)
	// - Preview [1453..1477]
	writeSub := func(p string) {
		dir := extsubs.Dir(cacheDir, p)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		ass := "[Script Info]\nTitle: DBZ\n\n[Events]\n" +
			"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
			"Dialogue: 0,0:00:00.00,0:00:50.00,OP,,0,0,0,,{\\k20}Cha-La Head-Cha-La 1\n" +
			"Dialogue: 0,0:00:51.00,0:01:45.00,OP,,0,0,0,,{\\k20}Cha-La Head-Cha-La 2\n" +
			"Dialogue: 0,0:01:48.00,0:01:55.00,Default,,0,0,0,,En el episodio anterior...\n" +
			"Dialogue: 0,0:02:50.00,0:02:55.00,Titulos,,0,0,0,,¡El despertar de Gohan!\n" +
			"Dialogue: 0,0:22:45.50,0:23:25.00,ED,,0,0,0,,{\\k20}Detekoi Tobikiri 1\n" +
			"Dialogue: 0,0:23:26.00,0:24:06.00,ED,,0,0,0,,{\\k20}Detekoi Tobikiri 2\n" +
			"Dialogue: 0,0:24:13.00,0:24:37.00,Preview,,0,0,0,,¡Hola, soy Goku! ¡No te lo pierdas!\n"
		if err := os.WriteFile(filepath.Join(dir, "0.spa.ass"), []byte(ass), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeSub(ep1Path)
	writeSub(ep2Path)

	// Seed cached audioIdx=1 fingerprints (like DBZ's 275 OP / 123 ED cached fps) with real OP [0..105s]
	// and real ED [1352.5..1447.0s] (13s EARLIER than subtitle lyrics 1365.5s!).
	rng := rand.New(rand.NewSource(244))
	op := randFP(rng, 848) // ~105s
	ed := randFP(rng, 763) // ~94.5s
	edPrefix := int((1352.5 - (dur - chunk)) / chromaprintHopSeconds)
	for _, p := range paths {
		introFP := embed(rng, op, 0, 1500)
		outroFP := embed(rng, ed, edPrefix, 240)
		kIn, err := ComputeFingerprintCacheKey(p, 0, chunk, 1)
		if err != nil {
			t.Fatal(err)
		}
		if err := PutCachedFingerprint(cacheDir, kIn, &CachedFingerprint{Duration: chunk, Fingerprint: introFP}); err != nil {
			t.Fatal(err)
		}
		kOut, err := ComputeFingerprintCacheKey(p, dur-chunk, chunk, 1)
		if err != nil {
			t.Fatal(err)
		}
		if err := PutCachedFingerprint(cacheDir, kOut, &CachedFingerprint{Duration: chunk, Fingerprint: outroFP}); err != nil {
			t.Fatal(err)
		}
	}

	var probeCalls atomic.Int32
	d := New(database, logger, nil, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
	d.probeFunc = func(_ context.Context, _, _ string) (*ffprobe.ProbeData, error) {
		probeCalls.Add(1)
		return nil, errors.New("should not ffprobe when audioIdx=1 fps are cached")
	}

	if err := d.ScanSeries(context.Background(), 12971); err != nil {
		t.Fatalf("ScanSeries: %v", err)
	}
	if probeCalls.Load() != 0 {
		t.Fatalf("probeCalls = %d, want 0 (cached audioIdx=1 fps must bypass Drive ffprobe)", probeCalls.Load())
	}

	var rows []models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ?", 12971).Order("episode_number").Find(&rows).Error; err != nil {
		t.Fatalf("query rows: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}

	// ep1 (had high-conf subtitle ED at 1365.5): Paso 2 fpcross refines ED start to ~1352.5,
	// bridges EdEnd to PreviewStart (1453), and keeps Recap & Preview from subtitles.
	if rows[0].Source != "fpcross" {
		t.Errorf("ep1 Source = %q, want fpcross (audio ED must supersede 13s-late subtitle ED)", rows[0].Source)
	}
	if !approx(rows[0].EdOffset, 1352.5, 2.0) {
		t.Errorf("ep1 EdOffset = %.1f, want ~1352.5 (not late subtitle 1365.5)", rows[0].EdOffset)
	}
	if !approx(rows[0].EdEnd, 1453.0, 2.0) {
		t.Errorf("ep1 EdEnd = %.1f, want ~1453.0 (bridged to PreviewStart)", rows[0].EdEnd)
	}
	if rows[0].RecapEnd <= rows[0].OpEnd || rows[0].PreviewStart != 1453 || rows[0].PreviewEnd != 1477 {
		t.Errorf("ep1 Recap/Preview not preserved from subtitles: %+v", rows[0])
	}

	// ep2 (had late/bloated community aniskip OP [0..176.7], ED [1381.87..1479.87]):
	// fpcross supersedes aniskip to real audio OP (~0..105) + ED (~1352.5..1453), preserving Recap & Preview.
	if rows[1].Source != "fpcross" {
		t.Errorf("ep2 Source = %q, want fpcross (audio must supersede community aniskip)", rows[1].Source)
	}
	if !approx(rows[1].OpEnd, 105.0, 2.0) {
		t.Errorf("ep2 OpEnd = %.1f, want ~105.0 (not bloated aniskip 176.7)", rows[1].OpEnd)
	}
	if !approx(rows[1].EdOffset, 1352.5, 2.0) {
		t.Errorf("ep2 EdOffset = %.1f, want ~1352.5 (not late aniskip 1381.87)", rows[1].EdOffset)
	}
	if rows[1].PreviewStart != 1453 || rows[1].PreviewEnd != 1477 {
		t.Errorf("ep2 Preview = [%.1f, %.1f], want [1453, 1477]", rows[1].PreviewStart, rows[1].PreviewEnd)
	}

	// ep3 (no subtitles at all): fpcross detects OP and ED from cached audioIdx=1 fps.
	if rows[2].Source != "fpcross" || !approx(rows[2].EdOffset, 1352.5, 2.0) {
		t.Errorf("ep3 = %+v, want fpcross with EdOffset ~1352.5", rows[2])
	}
}
