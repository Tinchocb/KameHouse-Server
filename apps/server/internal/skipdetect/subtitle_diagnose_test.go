package skipdetect

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/mediastream/extsubs"
	"kamehouse/internal/mkvsubs"
	"kamehouse/internal/mkvsubs/mkvtest"
	"kamehouse/internal/util"
)

type noopWS struct{}

func (noopWS) SendEvent(string, interface{})                {}
func (noopWS) SendEventTo(string, string, interface{}, ...bool) {}

func TestParseSRTAndVTTEvents(t *testing.T) {
	srt := "\ufeff1\r\n00:00:05,500 --> 00:00:09,000\r\n<i>¡Hola mundo!</i>\r\nSegunda línea\r\n\r\n2\r\n00:00:10,000 --> 00:00:14,000\r\n♪ Cantando la intro ♪\r\n"
	srtEvs := ParseSubtitlesByExt(strings.NewReader(srt), ".srt")
	if len(srtEvs) != 2 {
		t.Fatalf("SRT events = %d, want 2", len(srtEvs))
	}
	if srtEvs[0].Start != 5.5 || srtEvs[0].End != 9.0 {
		t.Errorf("SRT timing = [%.2f, %.2f], want [5.50, 9.00]", srtEvs[0].Start, srtEvs[0].End)
	}
	if srtEvs[0].CleanText != "¡Hola mundo! Segunda línea" {
		t.Errorf("SRT CleanText = %q", srtEvs[0].CleanText)
	}
	if !srtEvs[1].HasMusic {
		t.Error("esperaba HasMusic=true para línea con ♪")
	}

	vtt := "WEBVTT\n\nNOTE comentario ignorado\n\n00:12.500 --> 00:15.000 align:start\n<b>En el próximo episodio</b>\n"
	vttEvs := ParseSubtitlesByExt(strings.NewReader(vtt), "vtt")
	if len(vttEvs) != 1 {
		t.Fatalf("VTT events = %d, want 1", len(vttEvs))
	}
	if vttEvs[0].Start != 12.5 || vttEvs[0].End != 15.0 {
		t.Errorf("VTT timing = [%.2f, %.2f], want [12.50, 15.00]", vttEvs[0].Start, vttEvs[0].End)
	}
	if vttEvs[0].CleanText != "En el próximo episodio" {
		t.Errorf("VTT CleanText = %q", vttEvs[0].CleanText)
	}
}

func TestDiagnoseSeries_CrossEpisodePlainSRT(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, Duration: 1440},
		{EpisodeNumber: 2, Duration: 1440},
		{EpisodeNumber: 3, Duration: 1440},
	}

	eventsByEp := make(map[int][]SubEvent)
	sourcesByEp := make(map[int]SubSourceInfo)
	for _, ep := range episodes {
		sourcesByEp[ep.EpisodeNumber] = SubSourceInfo{Origin: "extsubs", Format: "srt"}
		eventsByEp[ep.EpisodeNumber] = []SubEvent{
			{Start: 2, End: 6, CleanText: "Diálogo único inicial", Format: "srt"},
			// OP sin estilos ni símbolos musicales, pero repetido entre episodios: 30s..120s (90s)
			{Start: 30, End: 55, CleanText: "Brilla el cielo azul sobre el horizonte", Format: "srt"},
			{Start: 56, End: 88, CleanText: "Corre sin mirar atrás en la aventura", Format: "srt"},
			{Start: 89, End: 120, CleanText: "Nuestro destino empieza hoy mismo", Format: "srt"},
			{Start: 180, End: 185, CleanText: "Escena del episodio", Format: "srt"},
			// ED repetido entre episodios: 1320s..1410s (90s)
			{Start: 1320, End: 1350, CleanText: "Cuando cae la tarde en silencio", Format: "srt"},
			{Start: 1351, End: 1380, CleanText: "Volaremos juntos hacia mañana", Format: "srt"},
			{Start: 1381, End: 1410, CleanText: "Hasta volvernos a encontrar otra vez", Format: "srt"},
		}
	}

	diags := DiagnoseSeriesSubtitles(episodes, eventsByEp, sourcesByEp)
	for _, ep := range episodes {
		d := diags[ep.EpisodeNumber]
		if d.Op == nil || d.Op.Start != 30 || d.Op.End != 120 {
			t.Fatalf("ep %d OP = %+v, want [30, 120]", ep.EpisodeNumber, d.Op)
		}
		if d.Ed == nil || d.Ed.Start != 1320 || d.Ed.End != 1410 {
			t.Fatalf("ep %d ED = %+v, want [1320, 1410]", ep.EpisodeNumber, d.Ed)
		}
		if d.NeedsFallback {
			t.Errorf("ep %d NeedsFallback = true, esperaba false con cross_ep_lyrics", ep.EpisodeNumber)
		}
	}
}

func TestDiagnoseSeries_RecapAndPreview(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, Duration: 1440},
		{EpisodeNumber: 2, Duration: 1440},
		{EpisodeNumber: 3, Duration: 1440},
	}

	// Ep 1: ASS con karaoke OP, placa de título (TitleCard) que cierra Recap, y Preview que acota ED por hueco.
	ep1Evs := []SubEvent{
		{Start: 0, End: 30, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening line 1"},
		{Start: 31, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening line 2"},
		{Start: 92, End: 100, Style: "Default", Format: "ass", CleanText: "En el episodio anterior, Goku entrenó duro."},
		{Start: 135, End: 140, Style: "Titulos", Format: "ass", CleanText: "El gran torneo comienza"},
		{Start: 200, End: 205, Style: "Default", Format: "ass", CleanText: "Empieza el capítulo"},
		{Start: 1315, End: 1319, Style: "Default", Format: "ass", CleanText: "Continuará..."},
		// Hueco de 90s (1319..1409) hasta el Preview
		{Start: 1409, End: 1415, Style: "Preview", Format: "ass", CleanText: "En el próximo episodio: ¡La final!"},
		{Start: 1415, End: 1434, Style: "Preview", Format: "ass", CleanText: "No te lo pierdas."},
	}

	// Ep 2: SRT plano con frase recap pre-OP y Preview.
	ep2Evs := []SubEvent{
		{Start: 5, End: 15, Format: "srt", CleanText: "Previously on Dragon Ball..."},
		{Start: 35, End: 125, Format: "srt", HasMusic: true, CleanText: "♪ Opening song ♪"},
		{Start: 1300, End: 1390, Format: "srt", HasMusic: true, CleanText: "♪ Ending song ♪"},
		{Start: 1395, End: 1420, Format: "srt", CleanText: "Next time on Dragon Ball: A new foe!"},
	}

	// Ep 3: SRT plano con título en MAYÚSCULAS post-OP (sin frase recap).
	ep3Evs := []SubEvent{
		{Start: 0, End: 90, Format: "srt", HasMusic: true, CleanText: "♪ Opening song ♪"},
		{Start: 92, End: 100, Format: "srt", CleanText: "Goku recordaba la pelea de ayer."},
		{Start: 140, End: 145, Format: "srt", CleanText: "LA BATALLA DECISIVA"},
		{Start: 1300, End: 1390, Format: "srt", HasMusic: true, CleanText: "♪ Ending song ♪"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{1: ep1Evs, 2: ep2Evs, 3: ep3Evs}, map[int]SubSourceInfo{
		1: {Origin: "cache", Format: "ass"},
		2: {Origin: "extsubs", Format: "srt"},
		3: {Origin: "extsubs", Format: "srt"},
	})

	d1 := diags[1]
	if d1.Recap == nil || d1.Recap.Start != 90 || d1.Recap.End != 135 {
		t.Fatalf("ep1 Recap = %+v, want [90, 135]", d1.Recap)
	}
	if d1.Preview == nil || d1.Preview.Start != 1409 || d1.Preview.End != 1434 {
		t.Fatalf("ep1 Preview = %+v, want [1409, 1434]", d1.Preview)
	}
	if d1.Ed == nil || d1.Ed.Start != 1319 || d1.Ed.End != 1409 {
		t.Fatalf("ep1 ED (por hueco antes del preview) = %+v, want [1319, 1409]", d1.Ed)
	}

	d2 := diags[2]
	if d2.Recap == nil || d2.Recap.Start != 5 || d2.Recap.End != 35 {
		t.Fatalf("ep2 Recap (pre-OP) = %+v, want [5, 35]", d2.Recap)
	}
	if d2.Preview == nil || d2.Preview.Start != 1395 || d2.Preview.End != 1420 {
		t.Fatalf("ep2 Preview = %+v, want [1395, 1420]", d2.Preview)
	}

	d3 := diags[3]
	if d3.Recap == nil || d3.Recap.Start != 90 || d3.Recap.End != 140 {
		t.Fatalf("ep3 Recap (título MAYÚSCULAS SRT) = %+v, want [90, 140]", d3.Recap)
	}
}

func TestLoadMKVCuedSubtitles_DriveOpenerAndLocal(t *testing.T) {
	synth := mkvtest.BuildSynth(mkvtest.SynthOptions{
		Secs:               140,
		VideoBytesPerSec:   64 << 10,
		SubtitleCues:       true,
		Tracks: []mkvtest.SynthTrack{
			{Kind: mkvtest.KindVideo},
			{Kind: mkvtest.KindAudio},
			{Kind: mkvtest.KindASS, Lang: "spa", Name: "Español", Events: []mkvtest.Event{
				{StartMs: 2_000, EndMs: 40_000, Style: "OP", Text: "{\\k30}Intro uno"},
				{StartMs: 41_000, EndMs: 92_000, Style: "OP", Text: "{\\k30}Intro dos"},
				{StartMs: 110_000, EndMs: 115_000, Style: "Titulos", Text: "El capítulo"},
			}},
		},
	})

	d := &Detector{}
	d.SetMKVSourceOpener(func(_ context.Context, _ string) (mkvsubs.Source, io.Closer, error) {
		return mkvsubs.BytesSource(synth.Bytes), nil, nil
	})

	evs, info := d.loadEpisodeSubtitles(context.Background(), episodeFile{
		Path:          "gdrive://FILEID123/ep01.mkv",
		EpisodeNumber: 1,
		Duration:      140,
	}, nil)
	if info.Origin != "mkv-cued" || info.Format != "ass" {
		t.Fatalf("mkv-cued info = %+v, want origin=mkv-cued format=ass", info)
	}
	if len(evs) != 3 {
		t.Fatalf("mkv-cued events = %d, want 3", len(evs))
	}
	if !evs[0].IsKaraoke {
		t.Error("esperaba IsKaraoke=true para el evento OP leído por cues")
	}
}

func TestScanSeries_SubtitlesFirstSkipsFpcalcWhenConfident(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "skip_sub_first", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()

	cacheDir := t.TempDir()
	epPath := filepath.Join(t.TempDir(), "ep01.mkv")
	if err := os.WriteFile(epPath, []byte("fake"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Crear subtítulo externo ASS con OP, Recap (placa), ED y Preview de alta confianza.
	extDir := extsubs.Dir(cacheDir, epPath)
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ass := `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:45.00,OP,,0,0,0,,{\k20}Opening part 1
Dialogue: 0,0:00:46.00,0:01:30.00,OP,,0,0,0,,{\k20}Opening part 2
Dialogue: 0,0:01:32.00,0:01:40.00,Default,,0,0,0,,En el episodio anterior...
Dialogue: 0,0:02:10.00,0:02:15.00,Titulos,,0,0,0,,Título del episodio
Dialogue: 0,0:21:40.00,0:22:25.00,ED,,0,0,0,,{\k20}Ending part 1
Dialogue: 0,0:22:26.00,0:23:10.00,ED,,0,0,0,,{\k20}Ending part 2
Dialogue: 0,0:23:15.00,0:23:40.00,Preview,,0,0,0,,En el próximo episodio: ¡Sorpresa!
`
	if err := os.WriteFile(filepath.Join(extDir, "100.ass"), []byte(ass), 0o644); err != nil {
		t.Fatal(err)
	}

	lf := models.LocalFile{
		Path:     epPath,
		Name:     "ep01.mkv",
		Metadata: []byte(`{"episode":1}`),
		MediaID:  77,
	}
	if err := database.Gorm().Create(&lf).Error; err != nil {
		t.Fatalf("Create LocalFile: %v", err)
	}

	// Nota: cacheDir no tiene binario fpcalc y tampoco se podrá bajar en este test unitario si no hace falta!
	// Como los subtítulos resuelven OP y ED con confianza >= 0.75, ScanSeries NO debe intentar usar fpcalc.
	d := New(database, logger, noopWS{}, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)

	// Primero probar DiagnoseSeries (dry-run): no debe escribir nada en DB.
	diags, err := d.DiagnoseSeries(context.Background(), 77, 1)
	if err != nil {
		t.Fatalf("DiagnoseSeries: %v", err)
	}
	if len(diags) != 1 || diags[0].NeedsFallback {
		t.Fatalf("DiagnoseSeries = %+v, esperaba 1 episodio sin NeedsFallback", diags)
	}
	var preCount int64
	database.Gorm().Model(&models.EpisodeSkipTime{}).Count(&preCount)
	if preCount != 0 {
		t.Fatalf("DiagnoseSeries escribió en DB (%d filas), debía ser dry-run", preCount)
	}

	if err := d.ScanSeries(context.Background(), 77); err != nil {
		t.Fatalf("ScanSeries falló (no debía requerir fpcalc): %v", err)
	}

	var row models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ? AND episode_number = ?", 77, 1).First(&row).Error; err != nil {
		t.Fatalf("no se guardó EpisodeSkipTime: %v", err)
	}
	if row.Source != "subtitle" {
		t.Errorf("Source = %q, want subtitle", row.Source)
	}
	if row.OpStart != 0 || row.OpEnd != 90 {
		t.Errorf("OP = [%.1f, %.1f], want [0, 90]", row.OpStart, row.OpEnd)
	}
	if row.RecapStart != 90 || row.RecapEnd != 130 {
		t.Errorf("Recap = [%.1f, %.1f], want [90, 130]", row.RecapStart, row.RecapEnd)
	}
	if row.EdOffset != 1300 || row.EdEnd != 1390 {
		t.Errorf("ED = [%.1f, %.1f], want [1300, 1390]", row.EdOffset, row.EdEnd)
	}
	if row.PreviewStart != 1395 || row.PreviewEnd != 1420 {
		t.Errorf("Preview = [%.1f, %.1f], want [1395, 1420]", row.PreviewStart, row.PreviewEnd)
	}
}

func TestDiagnoseSeries_SnapIntroToZeroAndExtendOutroToEnd(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, Duration: 1440},
		{EpisodeNumber: 2, Duration: 1440},
	}

	// Ep 1: instrumental OP lead-in (first lyric at 5s, no prior dialogue) and ED tail ending 10s before end.
	ep1 := []SubEvent{
		{Start: 5, End: 45, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening line 1"},
		{Start: 46, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening line 2"},
		{Start: 300, End: 305, Style: "Default", Format: "ass", CleanText: "Cuerpo del episodio"},
		{Start: 1345, End: 1390, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Ending line 1"},
		{Start: 1391, End: 1430, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Ending line 2"},
	}

	// Ep 2: 5s cold open dialogue before OP at 6s -> must NOT snap OP to 0.
	ep2 := []SubEvent{
		{Start: 1, End: 4.5, Style: "Default", Format: "ass", CleanText: "Diálogo frío antes del opening"},
		{Start: 6, End: 45, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening line 1"},
		{Start: 46, End: 95, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening line 2"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{1: ep1, 2: ep2}, map[int]SubSourceInfo{
		1: {Origin: "cache", Format: "ass"},
		2: {Origin: "cache", Format: "ass"},
	})

	if diags[1].Op == nil || diags[1].Op.Start != 0 || diags[1].Op.End != 90 {
		t.Fatalf("ep1 OP = %+v, want [0, 90]", diags[1].Op)
	}
	if diags[1].Ed == nil || diags[1].Ed.Start != 1345 || diags[1].Ed.End != 1440 {
		t.Fatalf("ep1 ED = %+v, want [1345, 1440]", diags[1].Ed)
	}
	if diags[2].Op == nil || diags[2].Op.Start != 6 || diags[2].Op.End != 95 {
		t.Fatalf("ep2 OP with cold open = %+v, want [6, 95]", diags[2].Op)
	}
}

func TestDiagnoseSeries_LayeredTitleCardPauseAndOverlayDialogueGap(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, Duration: 1440},
	}

	// ASS with Sign/Credits overlay inside dialogue_gap OP, plus layered duplicate title card and pre-OP recap block.
	evs := []SubEvent{
		// OP has no karaoke tags, only a staff sign overlay in the middle -> dialogue_gap must span 0..90!
		{Start: 15, End: 20, Style: "Credits", Format: "ass", CleanText: "Traducción: Fansub"},
		{Start: 45, End: 50, Style: "Signs", Format: "ass", CleanText: "Logo del estudio"},
		// Recap starts at 91s with a 5s pause before layered title card at 140s.
		{Start: 91, End: 98, Style: "Default", Format: "ass", CleanText: "En el capítulo anterior, la pelea continuó."},
		{Start: 103, End: 110, Style: "Default", Format: "ass", CleanText: "Goku reunió su energía."},
		// Layered ASS title card (2 identical lines at 140s).
		{Start: 140, End: 145, Style: "Default", Format: "ass", CleanText: "LA BATALLA FINAL"},
		{Start: 140.05, End: 145, Style: "Default", Format: "ass", CleanText: "LA BATALLA FINAL"},
		{Start: 500, End: 505, Style: "Default", Format: "ass", CleanText: "Escena del episodio"},
		{Start: 1315, End: 1319, Style: "Default", Format: "ass", CleanText: "Continuará..."},
		{Start: 1350, End: 1355, Style: "Signs", Format: "ass", CleanText: "Créditos finales"},
		{Start: 1409, End: 1435, Style: "Preview", Format: "ass", CleanText: "En el próximo episodio: ¡Victoria!"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{1: evs}, map[int]SubSourceInfo{
		1: {Origin: "cache", Format: "ass"},
	})
	d := diags[1]
	if d.Op == nil || d.Op.Start != 0 || d.Op.End != 91 {
		t.Fatalf("OP dialogue_gap = %+v, want [0, 91]", d.Op)
	}
	if d.Recap == nil || d.Recap.Start != 91 || d.Recap.End != 140 {
		t.Fatalf("Recap with layered title card = %+v, want [91, 140]", d.Recap)
	}
	if d.Ed == nil || d.Ed.Start != 1319 || d.Ed.End != 1409 {
		t.Fatalf("ED dialogue_gap_before_preview = %+v, want [1319, 1409]", d.Ed)
	}
}

func TestDiagnoseSeries_PreOpRecapExpandsToStartOfBlock(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, Duration: 1440},
	}
	evs := []SubEvent{
		{Start: 1.5, End: 4.5, Format: "srt", CleanText: "Goku enfrentó un poder terrible."},
		{Start: 5.5, End: 14, Format: "srt", CleanText: "En el capítulo anterior la Tierra tembló."},
		{Start: 35, End: 125, Format: "srt", HasMusic: true, CleanText: "♪ Opening ♪"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{1: evs}, map[int]SubSourceInfo{
		1: {Origin: "extsubs", Format: "srt"},
	})
	d := diags[1]
	if d.Recap == nil || d.Recap.Start != 0 || d.Recap.End != 35 {
		t.Fatalf("Pre-OP Recap = %+v, want [0, 35]", d.Recap)
	}
}

func TestScanSeries_PreservesLowConfOpEdWhenPreviewPresentAndEnrichesAniskip(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "skip_paso3_aniskip", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()

	cacheDir := t.TempDir()
	ep1Path := filepath.Join(t.TempDir(), "ep01.mkv")
	ep2Path := filepath.Join(t.TempDir(), "ep02.mkv")
	sp1Path := filepath.Join(t.TempDir(), "sp01.mkv")
	for _, p := range []string{ep1Path, ep2Path, sp1Path} {
		if err := os.WriteFile(p, []byte("fake"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Ep 1: dialogue_gap OP (0..90, conf 0.55) + Recap + dialogue_gap_before_preview ED (1319..1409, conf 0.70) + Preview (1409..1435).
	ext1 := extsubs.Dir(cacheDir, ep1Path)
	if err := os.MkdirAll(ext1, 0o755); err != nil {
		t.Fatal(err)
	}
	ass1 := `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:01:30.00,0:01:38.00,Default,,0,0,0,,En el episodio anterior...
Dialogue: 0,0:02:15.00,0:02:20.00,Titulos,,0,0,0,,Título uno
Dialogue: 0,0:21:55.00,0:21:59.00,Default,,0,0,0,,Continuará...
Dialogue: 0,0:23:29.00,0:23:55.00,Preview,,0,0,0,,En el próximo episodio: ¡Sigue!
`
	if err := os.WriteFile(filepath.Join(ext1, "100.ass"), []byte(ass1), 0o644); err != nil {
		t.Fatal(err)
	}

	// Ep 2: existing aniskip row without Recap/Preview -> should enrich Recap & Preview while keeping AniSkip OP/ED.
	ext2 := extsubs.Dir(cacheDir, ep2Path)
	if err := os.MkdirAll(ext2, 0o755); err != nil {
		t.Fatal(err)
	}
	ass2 := `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:01:32.00,0:01:40.00,Default,,0,0,0,,Resumen del episodio
Dialogue: 0,0:02:10.00,0:02:15.00,Titulos,,0,0,0,,Título dos
Dialogue: 0,0:23:20.00,0:23:45.00,Preview,,0,0,0,,En el próximo episodio: ¡Dos!
`
	if err := os.WriteFile(filepath.Join(ext2, "100.ass"), []byte(ass2), 0o644); err != nil {
		t.Fatal(err)
	}

	files := []models.LocalFile{
		{Path: ep1Path, Name: "ep01.mkv", Metadata: []byte(`{"type":"main","episode":1}`), MediaID: 88},
		{Path: ep2Path, Name: "ep02.mkv", Metadata: []byte(`{"type":"main","episode":2}`), MediaID: 88},
		{Path: sp1Path, Name: "sp01.mkv", Metadata: []byte(`{"type":"special","episode":1}`), MediaID: 88},
	}
	if err := database.Gorm().Create(&files).Error; err != nil {
		t.Fatalf("Create LocalFile: %v", err)
	}
	if err := database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID: 88, EpisodeNumber: 2, OpStart: 0, OpEnd: 90, EdOffset: 1320, EdEnd: 1400, Source: "aniskip", Confidence: 0.9,
	}).Error; err != nil {
		t.Fatalf("Create aniskip row: %v", err)
	}

	// Seed a dummy fpcalc binary in cacheDir so EnsureFpcalcBinary stays offline.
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

	d := New(database, logger, noopWS{}, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
	var updatedMediaID int
	d.SetOnSeriesUpdated(func(id int) { updatedMediaID = id })

	if err := d.ScanSeries(context.Background(), 88); err != nil {
		t.Fatalf("ScanSeries: %v", err)
	}
	if updatedMediaID != 88 {
		t.Errorf("onSeriesUpdated mediaID = %d, want 88", updatedMediaID)
	}

	var row1, row2 models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ? AND episode_number = ?", 88, 1).First(&row1).Error; err != nil {
		t.Fatalf("row1: %v", err)
	}
	if row1.OpStart != 0 || row1.OpEnd != 90 {
		t.Errorf("ep1 OP = [%.1f, %.1f], want [0, 90] (must not drop Paso 3 dialogue_gap)", row1.OpStart, row1.OpEnd)
	}
	if row1.RecapStart != 90 || row1.RecapEnd != 135 {
		t.Errorf("ep1 Recap = [%.1f, %.1f], want [90, 135]", row1.RecapStart, row1.RecapEnd)
	}
	if row1.EdOffset != 1319 || row1.EdEnd != 1409 {
		t.Errorf("ep1 ED = [%.1f, %.1f], want [1319, 1409] (must not drop Paso 3 ED)", row1.EdOffset, row1.EdEnd)
	}
	if row1.Source != "heuristic" {
		t.Errorf("ep1 Source = %q, want heuristic (low-conf dialogue_gap must not be labeled subtitle)", row1.Source)
	}

	if err := database.Gorm().Where("media_id = ? AND episode_number = ?", 88, 2).First(&row2).Error; err != nil {
		t.Fatalf("row2: %v", err)
	}
	if row2.Source != "aniskip" || row2.OpEnd != 90 || row2.EdOffset != 1320 {
		t.Errorf("ep2 AniSkip OP/ED overwritten: %+v", row2)
	}
	if row2.RecapStart != 90 || row2.RecapEnd != 130 {
		t.Errorf("ep2 Recap enrichment = [%.1f, %.1f], want [90, 130]", row2.RecapStart, row2.RecapEnd)
	}
	if row2.PreviewStart != 1400 || row2.PreviewEnd != 1425 {
		t.Errorf("ep2 Preview enrichment = [%.1f, %.1f], want [1400, 1425]", row2.PreviewStart, row2.PreviewEnd)
	}
}

func TestDiagnoseSeries_UnifiesOpRecapBoundariesAndSilentGaps(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, Duration: 1440},
		{EpisodeNumber: 2, Duration: 1440},
		{EpisodeNumber: 3, Duration: 1440},
		{EpisodeNumber: 4, Duration: 1440},
		{EpisodeNumber: 5, Duration: 1440},
		{EpisodeNumber: 6, Duration: 1440},
	}

	// Ep 1: Case C con flashback silencioso de 18s post-OP (<=20s, sin diálogo) -> Recap debe arrancar en op.End (90).
	ep1 := []SubEvent{
		{Start: 0, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening"},
		{Start: 95, End: 98, Style: "Signs", Format: "ass", CleanText: "Cartel de escena"},
		{Start: 108, End: 118, Style: "Default", Format: "ass", CleanText: "En el capítulo anterior, la pelea comenzó."},
		{Start: 119, End: 132, Style: "Default", Format: "ass", CleanText: "Todos reunieron su ki."},
	}

	// Ep 2: 17s entre op.End y frase recap CON diálogo real intermedio -> NO debe unir el diálogo al Recap.
	ep2 := []SubEvent{
		{Start: 0, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening"},
		{Start: 94, End: 98, Style: "Default", Format: "ass", CleanText: "¡Cuidado, viene un ataque!"},
		{Start: 107, End: 118, Style: "Default", Format: "ass", CleanText: "En el capítulo anterior, el enemigo huyó."},
		{Start: 119, End: 130, Style: "Default", Format: "ass", CleanText: "Pero prometió regresar."},
	}

	// Ep 3: Recap pre-OP cuando Case B supera 180s (cold open largo) + placa de título inmediata post-OP (295s):
	// Case C pre-OP NO debe usar titleStart post-OP ni cruzar el OP.
	ep3 := []SubEvent{
		{Start: 5, End: 15, Style: "Default", Format: "ass", CleanText: "Previously on Dragon Ball..."},
		{Start: 16, End: 35, Style: "Default", Format: "ass", CleanText: "Goku entrenó con Kaio."},
		{Start: 60, End: 65, Style: "Default", Format: "ass", CleanText: "Escena previa al opening."},
		{Start: 200, End: 290, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening"},
		{Start: 295, End: 300, Style: "Titulos", Format: "ass", CleanText: "El gran torneo"},
	}

	// Ep 4: Frase recap falsa completamente dentro del OP -> NO debe generar Recap solapado.
	ep4 := []SubEvent{
		{Start: 0, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening"},
		{Start: 15, End: 22, Style: "Default", Format: "ass", CleanText: "The story so far in lyrics"},
	}

	// Ep 5: Frase recap arranca en los últimos 6s del OP y continúa tras op.End -> Recap empieza en op.End (90).
	ep5 := []SubEvent{
		{Start: 0, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening"},
		{Start: 84, End: 93, Style: "Default", Format: "ass", CleanText: "En el capítulo anterior, el torneo terminó."},
		{Start: 94, End: 110, Style: "Default", Format: "ass", CleanText: "Ahora empieza una nueva amenaza."},
	}

	// Ep 6: Frase recap corta (7s) justo antes del OP [50..140] + placa de título a 145s:
	// Antes del fix, Case C emparejaba phraseStart=43 con titleStart=145 (102s) cruzando todo el OP.
	ep6 := []SubEvent{
		{Start: 43, End: 49, Style: "Default", Format: "ass", CleanText: "Previously on Dragon Ball..."},
		{Start: 50, End: 140, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Opening"},
		{Start: 145, End: 150, Style: "Titulos", Format: "ass", CleanText: "El comienzo"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{
		1: ep1, 2: ep2, 3: ep3, 4: ep4, 5: ep5, 6: ep6,
	}, map[int]SubSourceInfo{
		1: {Origin: "cache", Format: "ass"},
		2: {Origin: "cache", Format: "ass"},
		3: {Origin: "cache", Format: "ass"},
		4: {Origin: "cache", Format: "ass"},
		5: {Origin: "cache", Format: "ass"},
		6: {Origin: "cache", Format: "ass"},
	})

	if d1 := diags[1]; d1.Recap == nil || d1.Recap.Start != 90 || d1.Recap.End != 132 {
		t.Fatalf("ep1 silent lead-in Recap = %+v, want [90, 132]", d1.Recap)
	}
	if d2 := diags[2]; d2.Recap == nil || d2.Recap.Start != 107 || d2.Recap.End != 130 {
		t.Fatalf("ep2 story-interrupted Recap = %+v, want [107, 130]", d2.Recap)
	}
	if d3 := diags[3]; d3.Recap == nil || d3.Recap.Start != 5 || d3.Recap.End != 35 {
		t.Fatalf("ep3 pre-OP Recap with cold open = %+v, want [5, 35]", d3.Recap)
	}
	if d4 := diags[4]; d4.Recap != nil {
		t.Fatalf("ep4 mid-OP false phrase Recap = %+v, want nil", d4.Recap)
	}
	if d5 := diags[5]; d5.Recap == nil || d5.Recap.Start != 90 || d5.Recap.End != 110 {
		t.Fatalf("ep5 tail-OP Recap = %+v, want [90, 110]", d5.Recap)
	}
	if d6 := diags[6]; d6.Recap != nil {
		t.Fatalf("ep6 short pre-OP phrase with post-OP title = %+v, want nil (must not cross OP)", d6.Recap)
	}
}

func TestBridgeOpRecap_BothDirectionsAndOverlaps(t *testing.T) {
	silentEvs := []SubEvent{
		{Start: 0, End: 90, Format: "ass", Style: "OP", IsKaraoke: true, CleanText: "Opening"},
		{Start: 102, End: 130, Format: "ass", Style: "Default", CleanText: "Resumen"},
	}
	rs, re := bridgeOpRecap(silentEvs, 0, 90, 102, 130, nil, SagaSkipProfile{})
	if rs != 90 || re != 130 {
		t.Fatalf("OP->Recap silent bridge = [%v, %v], want [90, 130]", rs, re)
	}

	preOpEvs := []SubEvent{
		{Start: 5, End: 28, Format: "ass", Style: "Default", CleanText: "Previously on..."},
		{Start: 40, End: 130, Format: "ass", Style: "OP", IsKaraoke: true, CleanText: "Opening"},
	}
	rs, re = bridgeOpRecap(preOpEvs, 40, 130, 5, 28, nil, SagaSkipProfile{})
	if rs != 5 || re != 40 {
		t.Fatalf("Recap->OP silent bridge = [%v, %v], want [5, 40]", rs, re)
	}

	dialogueGapEvs := []SubEvent{
		{Start: 0, End: 90, Format: "ass", Style: "OP", IsKaraoke: true, CleanText: "Opening"},
		{Start: 95, End: 99, Format: "ass", Style: "Default", CleanText: "Escena de historia"},
		{Start: 102, End: 130, Format: "ass", Style: "Default", CleanText: "Resumen"},
	}
	rs, re = bridgeOpRecap(dialogueGapEvs, 0, 90, 102, 130, nil, SagaSkipProfile{})
	if rs != 102 || re != 130 {
		t.Fatalf("OP->Recap with dialogue gap = [%v, %v], want [102, 130]", rs, re)
	}

	// Overlaps must always normalize even when evs is nil.
	rs, re = bridgeOpRecap(nil, 0, 90, 86, 130, nil, SagaSkipProfile{})
	if rs != 90 || re != 130 {
		t.Fatalf("post-OP overlap = [%v, %v], want [90, 130]", rs, re)
	}
	rs, re = bridgeOpRecap(nil, 35, 125, 5, 40, nil, SagaSkipProfile{})
	if rs != 5 || re != 35 {
		t.Fatalf("pre-OP overlap = [%v, %v], want [5, 35]", rs, re)
	}
	rs, re = bridgeOpRecap(nil, 0, 90, 10, 80, nil, SagaSkipProfile{})
	if rs != 0 || re != 0 {
		t.Fatalf("contained recap = [%v, %v], want [0, 0]", rs, re)
	}

	// Silent 20s gap (<= 25s) bridges OP->Recap, matching frontend OPENING_MERGE_GAP_S.
	gap20Silent := []SubEvent{
		{Start: 0, End: 90, Format: "ass", Style: "OP", IsKaraoke: true, CleanText: "Opening"},
		{Start: 110, End: 145, Format: "ass", Style: "Default", CleanText: "En el capítulo anterior"},
	}
	rs, re = bridgeOpRecap(gap20Silent, 0, 90, 110, 145, nil, SagaSkipProfile{})
	if rs != 90 || re != 145 {
		t.Fatalf("OP->Recap 20s silent bridge = [%v, %v], want [90, 145]", rs, re)
	}

	// 20s gap WITH dialogue does not bridge.
	gap20Dialogue := []SubEvent{
		{Start: 0, End: 90, Format: "ass", Style: "OP", IsKaraoke: true, CleanText: "Opening"},
		{Start: 96, End: 100, Format: "ass", Style: "Default", CleanText: "Escena de historia"},
		{Start: 110, End: 145, Format: "ass", Style: "Default", CleanText: "En el capítulo anterior"},
	}
	rs, re = bridgeOpRecap(gap20Dialogue, 0, 90, 110, 145, nil, SagaSkipProfile{})
	if rs != 110 || re != 145 {
		t.Fatalf("OP->Recap 20s dialogue gap = [%v, %v], want [110, 145]", rs, re)
	}
}

func TestIsBogusAniskipRecap_DropsMidEpisodeRecapOnOverride(t *testing.T) {
	if !isBogusAniskipRecap(0, 85, 143.33, 233.33) {
		t.Fatalf("expected mid-episode aniskip recap (58s after OP) to be rejected")
	}
	if isBogusAniskipRecap(0, 85, 90, 145) {
		t.Fatalf("expected contiguous post-OP recap to be accepted")
	}

	d := &Detector{}
	existing := map[int]models.EpisodeSkipTime{
		1: {MediaID: 62715, EpisodeNumber: 1, OpStart: 0, OpEnd: 85, RecapStart: 143.33, RecapEnd: 233.33, EdOffset: 1320, EdEnd: 1380, Source: "aniskip", Confidence: 5},
	}
	results := map[int]detResult{
		1: {OpStart: 0, OpEnd: 85, EdOffset: 1320, EdEnd: 1380, Source: "animethemes", Confidence: 0.95},
	}
	rows := d.buildRows(62715, results, existing)
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].RecapStart != 0 || rows[0].RecapEnd != 0 {
		t.Fatalf("bogus aniskip recap was carried over into animethemes row: [%.2f, %.2f]", rows[0].RecapStart, rows[0].RecapEnd)
	}
}

func TestScanSeries_AniskipDifferentOpEndAlignsRecapWithoutOverlap(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "skip_aniskip_op_align", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()

	cacheDir := t.TempDir()
	epPath := filepath.Join(t.TempDir(), "ep01.mkv")
	if err := os.WriteFile(epPath, []byte("fake"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Subtitles have high-confidence OP [0..86] and Recap [86..130], while AniSkip row has OP [0..90] (missing Recap).
	extDir := extsubs.Dir(cacheDir, epPath)
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ass := `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:45.00,OP,,0,0,0,,{\k20}Opening part 1
Dialogue: 0,0:00:46.00,0:01:26.00,OP,,0,0,0,,{\k20}Opening part 2
Dialogue: 0,0:01:31.00,0:01:38.00,Default,,0,0,0,,En el episodio anterior...
Dialogue: 0,0:02:10.00,0:02:15.00,Titulos,,0,0,0,,Título del episodio
`
	if err := os.WriteFile(filepath.Join(extDir, "100.ass"), []byte(ass), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := database.Gorm().Create(&models.LocalFile{
		Path: epPath, Name: "ep01.mkv", Metadata: []byte(`{"type":"main","episode":1}`), MediaID: 99,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID: 99, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, EdOffset: 1320, EdEnd: 1410, Source: "aniskip", Confidence: 0.9,
	}).Error; err != nil {
		t.Fatal(err)
	}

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

	d := New(database, logger, noopWS{}, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
	if err := d.ScanSeries(context.Background(), 99); err != nil {
		t.Fatalf("ScanSeries: %v", err)
	}

	var row models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ? AND episode_number = ?", 99, 1).First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.OpEnd != 90 {
		t.Fatalf("AniSkip OpEnd = %v, want 90", row.OpEnd)
	}
	if row.RecapStart != 90 || row.RecapEnd != 130 {
		t.Fatalf("enriched Recap = [%.1f, %.1f], want [90, 130] (no overlap with AniSkip OpEnd=90)", row.RecapStart, row.RecapEnd)
	}
}

func TestScanSeries_AnimethemesEnrichesRecapAndPreviewWithoutFpcalc(t *testing.T) {
	logger := util.NewLogger()
	database, err := db.NewDatabase(context.Background(), t.TempDir(), "skip_animethemes_enrich", logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	defer database.Close()

	// Sin binario fpcalc ni athClient: verifica que animethemesEnrich no dispara Paso 2.
	cacheDir := t.TempDir()
	epPath := filepath.Join(t.TempDir(), "ep01.mkv")
	if err := os.WriteFile(epPath, []byte("fake"), 0o644); err != nil {
		t.Fatal(err)
	}

	extDir := extsubs.Dir(cacheDir, epPath)
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ass := `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:45.00,OP,,0,0,0,,{\k20}Opening part 1
Dialogue: 0,0:00:46.00,0:01:26.00,OP,,0,0,0,,{\k20}Opening part 2
Dialogue: 0,0:01:31.00,0:01:38.00,Default,,0,0,0,,En el episodio anterior...
Dialogue: 0,0:02:10.00,0:02:15.00,Titulos,,0,0,0,,Título del episodio
Dialogue: 0,0:23:20.00,0:23:45.00,Preview,,0,0,0,,En el próximo episodio: ¡La batalla final!
`
	if err := os.WriteFile(filepath.Join(extDir, "100.ass"), []byte(ass), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := database.Gorm().Create(&models.LocalFile{
		Path: epPath, Name: "ep01.mkv", Metadata: []byte(`{"type":"main","episode":1}`), MediaID: 101,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID: 101, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, EdOffset: 1320, EdEnd: 1400, Source: "animethemes", Confidence: 1.0,
	}).Error; err != nil {
		t.Fatal(err)
	}

	d := New(database, logger, noopWS{}, cacheDir, "no-ffmpeg", "no-ffprobe", nil, nil)
	if err := d.ScanSeries(context.Background(), 101); err != nil {
		t.Fatalf("ScanSeries: %v", err)
	}

	var row models.EpisodeSkipTime
	if err := database.Gorm().Where("media_id = ? AND episode_number = ?", 101, 1).First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.Source != "animethemes" || row.OpStart != 0 || row.OpEnd != 90 || row.EdOffset != 1320 || row.EdEnd != 1400 {
		t.Fatalf("OP/ED/Source de animethemes alterados: %+v", row)
	}
	if row.RecapStart != 90 || row.RecapEnd != 130 {
		t.Fatalf("Recap enriquecido = [%.1f, %.1f], want [90, 130]", row.RecapStart, row.RecapEnd)
	}
	if row.PreviewStart != 1400 || row.PreviewEnd != 1425 {
		t.Fatalf("Preview enriquecido = [%.1f, %.1f], want [1400, 1425]", row.PreviewStart, row.PreviewEnd)
	}
}

func TestPreviewPhraseRe_ProximamenteAndStandaloneAvance(t *testing.T) {
	shouldMatch := []string{
		"Próximamente en Dragon Ball Z",
		"proximamente en el próximo capítulo",
		"Avance",
		"AVANCE",
		"Avance:",
		"¡Avance!",
		"Avance.",
		"Avance: La batalla final",
	}
	for _, text := range shouldMatch {
		if !previewPhraseRe.MatchString(text) {
			t.Errorf("previewPhraseRe did not match %q", text)
		}
	}

	shouldNotMatch := []string{
		"No dejes que avance más",
		"Que avance el enemigo",
		"Avance rápido hacia la montaña",
		"Avancen todos al ataque",
	}
	for _, text := range shouldNotMatch {
		if previewPhraseRe.MatchString(text) {
			t.Errorf("previewPhraseRe falsely matched mid-sentence verb %q", text)
		}
	}
}

func TestDiagnoseSeries_BridgesEdInstrumentalTailToPreview(t *testing.T) {
	episodes := []episodeFile{
		// Ep 1: DBZ 8.7s tail (1440.6 -> 1449.3)
		{EpisodeNumber: 1, SagaKey: "dbz", Duration: 1479},
		// Ep 2: GT ED3 22.7s tail (1432.3 -> 1455.0)
		{EpisodeNumber: 2, SagaKey: "gt", Duration: 1480},
		// Ep 3: 12s gap WITH real story dialogue between ED and Preview -> must NOT bridge
		{EpisodeNumber: 3, SagaKey: "tag", Duration: 1480},
	}

	ep1 := []SubEvent{
		{Start: 1365.5, End: 1402.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Romantic ageru yo verso uno"},
		{Start: 1403.0, End: 1440.6, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Romantic ageru yo verso dos"},
		{Start: 1449.3, End: 1451.5, Style: "Default", Format: "ass", CleanText: "Avance"},
		{Start: 1452.0, End: 1476.0, Style: "Default", Format: "ass", CleanText: "¡Hola, soy Goku! ¡No te lo pierdas!"},
	}
	ep2 := []SubEvent{
		{Start: 1375.4, End: 1405.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Blue velvet verso uno"},
		{Start: 1406.0, End: 1432.3, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Blue velvet verso dos"},
		{Start: 1455.0, End: 1478.0, Style: "Preview", Format: "ass", CleanText: "En el próximo episodio: ¡El regreso!"},
	}
	ep3 := []SubEvent{
		{Start: 1350.0, End: 1425.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Ending song full"},
		{Start: 1428.0, End: 1434.0, Style: "Default", Format: "ass", CleanText: "Escena post-créditos con diálogo real."},
		{Start: 1437.0, End: 1465.0, Style: "Preview", Format: "ass", CleanText: "En el próximo episodio: ¡Sorpresa!"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{1: ep1, 2: ep2, 3: ep3}, map[int]SubSourceInfo{
		1: {Origin: "mkv-cued", Format: "ass"},
		2: {Origin: "mkv-cued", Format: "ass"},
		3: {Origin: "mkv-cued", Format: "ass"},
	})

	if d1 := diags[1]; d1.Ed == nil || d1.Ed.Start != 1365.5 || d1.Ed.End != 1449.3 {
		t.Fatalf("ep1 DBZ 8.7s tail ED = %+v, want [1365.5, 1449.3]", d1.Ed)
	}
	if d1 := diags[1]; d1.Preview == nil || d1.Preview.Start != 1449.3 || d1.Preview.End != 1476.0 {
		t.Fatalf("ep1 DBZ Avance Preview = %+v, want [1449.3, 1476.0]", d1.Preview)
	}
	if d2 := diags[2]; d2.Ed == nil || d2.Ed.Start != 1375.4 || d2.Ed.End != 1455.0 {
		t.Fatalf("ep2 GT ED3 22.7s tail ED = %+v, want [1375.4, 1455.0]", d2.Ed)
	}
	if d3 := diags[3]; d3.Ed == nil || d3.Ed.Start != 1350.0 || d3.Ed.End != 1425.0 {
		t.Fatalf("ep3 ED with post-ED dialogue = %+v, want [1350, 1425] (must not bridge across dialogue)", d3.Ed)
	}
}

func TestDiagnoseSeries_EarlyPreviewAnchoredToEOFAndDBS60sEdPreserved(t *testing.T) {
	episodes := []episodeFile{
		// DBZ E110: early false preview match at 1333.7..1344.8, real ED 1365..1441, real Preview 1451..1477
		{EpisodeNumber: 110, SagaKey: "garlic", Duration: 1479},
		// DBS E027: early false preview at 1209.7..1246.5, real 60s ED 1296..1355, undetected 26s preview tail (5 lines)
		{EpisodeNumber: 27, SagaKey: "dbs", Duration: 1386},
		// Early match inside last 90s BEFORE a 60s ED -> must never produce PreviewStart < EdEnd - 2
		{EpisodeNumber: 28, SagaKey: "dbs", Duration: 1386},
	}

	ep110 := []SubEvent{
		{Start: 1333.7, End: 1344.8, Format: "srt", CleanText: "¡No te lo pierdas, Gohan, ataca ahora!"},
		{Start: 1365.0, End: 1402.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Ending verso uno"},
		{Start: 1403.0, End: 1441.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "Ending verso dos"},
		{Start: 1451.0, End: 1477.0, Style: "Default", Format: "ass", CleanText: "¡Hola, soy Goku! En el próximo episodio..."},
	}

	ep27 := []SubEvent{
		{Start: 1209.7, End: 1218.0, Format: "srt", CleanText: "No te lo pierdas, Freezer viene hacia acá."},
		{Start: 1220.0, End: 1246.5, Format: "srt", CleanText: "Tenemos que detenerlo antes de que destruya la Tierra."},
		{Start: 1296.0, End: 1325.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "DBS ending verso uno"},
		{Start: 1326.0, End: 1355.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "DBS ending verso dos"},
		// Undetected preview tail (~26s, 5 lines, no known preview phrase)
		{Start: 1357.0, End: 1361.0, Style: "Default", Format: "ass", CleanText: "Champa aparece ante Bills."},
		{Start: 1362.0, End: 1367.0, Style: "Default", Format: "ass", CleanText: "Un torneo entre universos comienza."},
		{Start: 1368.0, End: 1373.0, Style: "Default", Format: "ass", CleanText: "Goku y Vegeta se preparan."},
		{Start: 1374.0, End: 1378.0, Style: "Default", Format: "ass", CleanText: "El destino de la Tierra está en juego."},
		{Start: 1379.0, End: 1383.0, Style: "Default", Format: "ass", CleanText: "La gran aventura continúa."},
	}

	ep28 := []SubEvent{
		{Start: 1298.0, End: 1306.0, Style: "Default", Format: "ass", CleanText: "¡No te lo pierdas, mira ese ataque!"},
		{Start: 1315.0, End: 1345.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "DBS ending verso uno"},
		{Start: 1346.0, End: 1375.0, Style: "ED", Format: "ass", IsKaraoke: true, CleanText: "DBS ending verso dos"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{110: ep110, 27: ep27, 28: ep28}, map[int]SubSourceInfo{
		110: {Origin: "mkv-cued", Format: "ass"},
		27:  {Origin: "mkv-cued", Format: "ass"},
		28:  {Origin: "mkv-cued", Format: "ass"},
	})

	d110 := diags[110]
	if d110.Preview == nil || d110.Preview.Start != 1451.0 || d110.Preview.End != 1477.0 {
		t.Fatalf("DBZ E110 Preview = %+v, want [1451, 1477] (must ignore early 1333.7 match)", d110.Preview)
	}
	if d110.Ed == nil || d110.Ed.Start != 1365.0 || d110.Ed.End != 1451.0 {
		t.Fatalf("DBZ E110 ED = %+v, want [1365, 1451]", d110.Ed)
	}

	d27 := diags[27]
	if d27.Preview != nil {
		t.Fatalf("DBS E027 Preview = %+v, want nil (early 1209.7 false match must be rejected)", d27.Preview)
	}
	if d27.Ed == nil || d27.Ed.Start != 1296.0 || d27.Ed.End != 1355.0 {
		t.Fatalf("DBS E027 60s ED = %+v, want [1296, 1355] (must survive 26s undetected preview tail)", d27.Ed)
	}

	d28 := diags[28]
	if d28.Ed == nil || d28.Ed.Start != 1315.0 {
		t.Fatalf("DBS E028 ED = %+v, want start 1315", d28.Ed)
	}
	if d28.Preview != nil && d28.Preview.Start < d28.Ed.End-2.0 {
		t.Fatalf("DBS E028 violated invariant PreviewStart (%.1f) < EdEnd-2 (%.1f)", d28.Preview.Start, d28.Ed.End-2.0)
	}
}

func TestDiagnoseEdSegment_CrossEpBeatsLearnedStyleAndRejectsMidEpisodeDialogue(t *testing.T) {
	// 1) saga_learned_style (sWin) de 90s NO debe ganar a cross_ep_lyrics (cWin) de 60s cuando son disjuntos.
	profile := SagaSkipProfile{EdStyles: []string{"LearnedStyle"}}
	repeated := map[string]bool{
		"cancion real del cierre verso uno": true,
		"cancion real del cierre verso dos": true,
	}
	evs := []SubEvent{
		{Start: 1280, End: 1325, Style: "LearnedStyle", Format: "ass", CleanText: "bloque largo de estilo aprendido uno"},
		{Start: 1326, End: 1370, Style: "LearnedStyle", Format: "ass", CleanText: "bloque largo de estilo aprendido dos"},
		{Start: 1375, End: 1405, Style: "Default", Format: "ass", CleanText: "Cancion real del cierre verso uno"},
		{Start: 1406, End: 1435, Style: "Default", Format: "ass", CleanText: "Cancion real del cierre verso dos"},
	}
	ed := diagnoseEdSegment(evs, 1440, repeated, nil, profile)
	if ed == nil || ed.Start != 1375 || ed.End != 1440 {
		t.Fatalf("ED = %+v, want cross_ep_lyrics [1375, 1440] over longer disjoint saga_learned_style [1280, 1370]", ed)
	}

	// 2) Dragon Ball mid-episode false positive (1005..1135 con preview en 1445) -> rechazado.
	midWithPreview := []SubEvent{
		{Start: 1005, End: 1070, Style: "LearnedStyle", Format: "ass", CleanText: "escena de pelea parte uno"},
		{Start: 1071, End: 1135, Style: "LearnedStyle", Format: "ass", CleanText: "escena de pelea parte dos"},
		{Start: 1200, End: 1205, Style: "Default", Format: "ass", CleanText: "diálogo posterior uno"},
		{Start: 1300, End: 1305, Style: "Default", Format: "ass", CleanText: "diálogo posterior dos"},
		{Start: 1445, End: 1468, Style: "Preview", Format: "ass", CleanText: "En el próximo episodio: ¡El torneo!"},
	}
	pr := &SegmentDiagnosis{Start: 1445, End: 1468, Confidence: 0.88}
	if badEd := diagnoseEdSegment(midWithPreview, 1470, nil, pr, profile); badEd != nil {
		t.Fatalf("mid-episode ED with preview 310s later = %+v, want nil", badEd)
	}

	// 3) Mid-episode false positive SIN preview pero con diálogo sustancial posterior (>35s span) -> rechazado.
	midNoPreview := []SubEvent{
		{Start: 1180, End: 1220, Style: "LearnedStyle", Format: "ass", CleanText: "bloque medio uno"},
		{Start: 1221, End: 1260, Style: "LearnedStyle", Format: "ass", CleanText: "bloque medio dos"},
		{Start: 1270, End: 1274, Style: "Default", Format: "ass", CleanText: "Goku responde al enemigo."},
		{Start: 1290, End: 1295, Style: "Default", Format: "ass", CleanText: "La pelea sigue en la montaña."},
		{Start: 1320, End: 1325, Style: "Default", Format: "ass", CleanText: "Krillin observa sorprendido."},
		{Start: 1350, End: 1355, Style: "Default", Format: "ass", CleanText: "El ataque impacta con fuerza."},
		{Start: 1390, End: 1395, Style: "Default", Format: "ass", CleanText: "Continuamos en el cierre del episodio."},
	}
	if badEd := diagnoseEdSegment(midNoPreview, 1440, nil, nil, profile); badEd != nil {
		t.Fatalf("mid-episode ED with heavy post-ED dialogue (no preview) = %+v, want nil", badEd)
	}
}

func TestSubDialogueGap_RejectsLateOpGapsAndLongLeadingSilence(t *testing.T) {
	// 1) Dragon Ball E012/E023 regression: leading silence [0, 132.3] > 130s (OP 0..108.7s + silent lead-in)
	// followed by a mid-episode fight silence 258..324s -> MUST return nil, NOT [258, 324]!
	dbE012 := []SubEvent{
		{Start: 132.3, End: 136.0, Style: "Default", Format: "ass", CleanText: "Narrador: Goku busca la esfera."},
		{Start: 140.0, End: 145.0, Style: "Default", Format: "ass", CleanText: "Bulma grita en el bosque."},
		{Start: 254.0, End: 258.0, Style: "Default", Format: "ass", CleanText: "¡Cuidado, ahí viene!"},
		// 66s fight silence 258..324 inside [0, 360]
		{Start: 324.0, End: 328.0, Style: "Default", Format: "ass", CleanText: "¡Lo logramos!"},
	}
	if gap := subDialogueGap(dbE012, 0, subOpZoneSec); gap != nil {
		t.Fatalf("DB E012 subDialogueGap = %v, want nil (must not skip >130s leading silence to pick mid-episode fight silence)", gap)
	}
	if op := diagnoseOpSegment(dbE012, nil, SagaSkipProfile{}); op != nil {
		t.Fatalf("DB E012 diagnoseOpSegment = %+v, want nil", op)
	}

	// 2) Late OP dialogue gap starting after 180s (even with normal early dialogue) -> MUST return nil.
	lateFightSilence := []SubEvent{
		{Start: 10.0, End: 15.0, Style: "Default", Format: "ass", CleanText: "Diálogo temprano uno."},
		{Start: 60.0, End: 65.0, Style: "Default", Format: "ass", CleanText: "Diálogo temprano dos."},
		{Start: 120.0, End: 125.0, Style: "Default", Format: "ass", CleanText: "Diálogo temprano tres."},
		{Start: 180.0, End: 185.0, Style: "Default", Format: "ass", CleanText: "Empieza la pelea silenciosa."},
		// 90s silence starting at 185.0 > 180.0
		{Start: 275.0, End: 280.0, Style: "Default", Format: "ass", CleanText: "Termina la pelea."},
	}
	if gap := subDialogueGap(lateFightSilence, 0, subOpZoneSec); gap != nil {
		t.Fatalf("late fight silence gap = %v, want nil (starts after 180s)", gap)
	}

	// 3) Valid cold-open OP gap starting <= 180s must win and ignore a longer silence after 180s.
	coldOpenThenFight := []SubEvent{
		{Start: 5.0, End: 25.0, Style: "Default", Format: "ass", CleanText: "Cold open corto."},
		// 85s OP gap at 25..110 (starts <= 180)
		{Start: 110.0, End: 115.0, Style: "Default", Format: "ass", CleanText: "Arranca el episodio."},
		{Start: 195.0, End: 200.0, Style: "Default", Format: "ass", CleanText: "Pelea larga."},
		// 115s fight silence at 200..315 (starts > 180) -> must be ignored
		{Start: 315.0, End: 320.0, Style: "Default", Format: "ass", CleanText: "Fin de la pelea."},
	}
	gap := subDialogueGap(coldOpenThenFight, 0, subOpZoneSec)
	if gap == nil || gap[0] != 25.0 || gap[1] != 110.0 {
		t.Fatalf("cold-open gap = %v, want [25, 110]", gap)
	}
}
