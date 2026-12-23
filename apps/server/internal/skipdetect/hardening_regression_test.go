package skipdetect

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	ffprobe "gopkg.in/vansante/go-ffprobe.v2"

	"kamehouse/internal/mkvsubs"
)

func TestParseSubtitles_DrawingsNegativesUnsortedAndCueArrows(t *testing.T) {
	ass := "\ufeff[Script Info]\r\nTitle: Test\r\n\r\n[Events]\r\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n" +
		// Unsorted event (starts at 100s)
		"Dialogue: 0,0:01:40.00,0:01:45.00,Default,,0,0,0,,Diálogo principal\r\n" +
		// Drawing-only event inside OP should not pollute dialogue gap
		"Dialogue: 0,0:00:15.00,0:00:25.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100 0 100\r\n" +
		// Mixed drawing + real text
		"Dialogue: 0,0:02:00.00,0:02:04.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}Texto real\r\n" +
		// Invalid negative / reversed timing (must be skipped)
		"Dialogue: 0,0:00:50.00,0:00:40.00,Default,,0,0,0,,Invertido\r\n" +
		"Dialogue: 0,-0:00:05.00,0:00:10.00,Default,,0,0,0,,Negativo\r\n" +
		// Early OP karaoke appearing after in file
		"Dialogue: 0,0:00:05.00,0:01:30.00,OP,,0,0,0,,{\\k30}Intro song\r\n"

	evs := ParseSubtitlesByExt(strings.NewReader(ass), ".ass")
	if len(evs) != 3 {
		t.Fatalf("ASS events = %d, want 3 (%+v)", len(evs), evs)
	}
	if evs[0].Start != 5 || evs[0].CleanText != "Intro song" {
		t.Errorf("expected sorted OP first, got %+v", evs[0])
	}
	if evs[2].CleanText != "Texto real" {
		t.Errorf("expected drawing stripped leaving 'Texto real', got %q", evs[2].CleanText)
	}

	// ParseASSHints must also strip BOM and ignore drawing-only lines in dialogueGap.
	hint := ParseASSHints(strings.NewReader(ass), 1440)
	if hint.GapWindow == nil || hint.GapWindow[0] != 0 || hint.GapWindow[1] != 100 {
		t.Errorf("GapWindow = %+v, want [0, 100]", hint.GapWindow)
	}

	// SRT/VTT: literal "-->" in cue text must not split cue; {\an8} stripped; negative timestamps rejected.
	srt := "\ufeff1\r\n00:00:10,000 --> 00:00:15,000\r\n{\\an8}Ruta A --> B\r\n\r\n2\r\n-00:00:05,000 --> 00:00:08,000\r\nBad neg\r\n"
	srtEvs := ParseSubtitlesByExt(strings.NewReader(srt), ".srt")
	if len(srtEvs) != 1 {
		t.Fatalf("SRT events = %d, want 1 (%+v)", len(srtEvs), srtEvs)
	}
	if srtEvs[0].CleanText != "Ruta A --> B" {
		t.Errorf("SRT CleanText = %q, want 'Ruta A --> B'", srtEvs[0].CleanText)
	}
}

func TestSubtitleLoader_PrefersDialogueOverSignsAndLanguageTokens(t *testing.T) {
	if got := trackLangRank("japanese_signs"); got != 0 {
		t.Errorf("trackLangRank('japanese_signs') = %d, want 0", got)
	}
	if got := trackLangRank("subtitles_full"); got != 0 {
		t.Errorf("trackLangRank('subtitles_full') = %d, want 0", got)
	}
	if got := trackLangRank("1.spa.ass"); got != 20 {
		t.Errorf("trackLangRank('1.spa.ass') = %d, want 20", got)
	}

	// MKV track selection: track 0 is Spanish Signs/Carteles, track 1 is Spanish Dialogue.
	tracks := []*mkvsubs.Track{
		{Number: 1, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/ASS", Language: "spa", Name: "Español (Carteles y Canciones)"},
		{Number: 2, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/ASS", Language: "spa", Name: "Español Latino (Diálogos)"},
	}
	picked := pickBestMKVSubtitleTrack(tracks)
	if picked == nil || picked.Number != 2 {
		t.Fatalf("picked track = %+v, want track 2 (Dialogue)", picked)
	}

	// Unlabelled Signs-only .ass in dir vs full dialogue .srt -> must pick full dialogue .srt.
	dir := t.TempDir()
	signsOnly := "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 0,0:00:05.00,0:00:10.00,Signs,,0,0,0,,Cartel 1\n" +
		"Dialogue: 0,0:00:12.00,0:00:16.00,OP,,0,0,0,,{\\k10}Letra\n"
	if err := os.WriteFile(filepath.Join(dir, "0.spa.ass"), []byte(signsOnly), 0o644); err != nil {
		t.Fatal(err)
	}
	var srtB strings.Builder
	for i := 1; i <= 15; i++ {
		fmt.Fprintf(&srtB, "%d\n00:0%d:00,000 --> 00:0%d:03,000\nLínea de diálogo %d\n\n", i, i%9, i%9, i)
	}
	fullSRT := filepath.Join(dir, "1.spa.srt")
	if err := os.WriteFile(fullSRT, []byte(srtB.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	evs, chosen, ext := loadBestSubtitleFromDir(dir)
	if chosen != fullSRT || ext != ".srt" || len(evs) != 15 {
		t.Fatalf("loadBestSubtitleFromDir chose (%q, %q, %d evs), want (%q, '.srt', 15)", chosen, ext, len(evs), fullSRT)
	}
}

func TestCoalesceMKVCues_PreservesFullWindowCoverage(t *testing.T) {
	// Simulate 1000 karaoke FX cues clustered in 0..45s + recap cues at 100s + title card at 140s.
	cues := make([]mkvsubs.SubCue, 0, 1010)
	for i := 0; i < 1000; i++ {
		cues = append(cues, mkvsubs.SubCue{Track: 1, TimeMs: int64((i / 20) * 1000)})
	}
	cues = append(cues,
		mkvsubs.SubCue{Track: 1, TimeMs: 100_000},
		mkvsubs.SubCue{Track: 1, TimeMs: 140_000},
	)
	got := coalesceMKVCues(cues, maxCuedPerWindow)
	if len(got) > maxCuedPerWindow {
		t.Fatalf("len(got) = %d, exceeds cap %d", len(got), maxCuedPerWindow)
	}
	if got[len(got)-1].TimeMs != 140_000 {
		t.Fatalf("last cue TimeMs = %d, want 140000 (title card must not be truncated)", got[len(got)-1].TimeMs)
	}
}

func TestDiagnoseSeries_DragonBallAndGeneralAnimeHardening(t *testing.T) {
	episodes := []episodeFile{
		{EpisodeNumber: 1, SagaKey: "dbs", Duration: 1440},
		{EpisodeNumber: 2, SagaKey: "dbs", Duration: 1440},
	}

	// Plain SRT with repeated ED lyrics + repeated "¡Hola, soy Son Goku!" / "¡No te lo pierdas!" preview.
	// Also OP has ASS karaoke [0..90] while cross-ep only matched [20..75] (<0.70 overlap).
	// Plus ALL CAPS shouted dialogue at 130s must NOT trigger false recap!
	ep1 := []SubEvent{
		{Start: 0, End: 20, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Primera estrofa única"},
		{Start: 20, End: 55, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Estribillo compartido del opening"},
		{Start: 56, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Segunda parte compartida"},
		{Start: 120, End: 124, Style: "Default", Format: "ass", CleanText: "¡MALDITO FREEZER, PAGARÁS POR ESTO!"},
		{Start: 125, End: 129, Style: "Default", Format: "ass", CleanText: "Esto no es un resumen, es una pelea real."},
		{Start: 1320, End: 1360, Style: "Default", Format: "ass", CleanText: "Canción de cierre verso uno"},
		{Start: 1361, End: 1400, Style: "Default", Format: "ass", CleanText: "Canción de cierre verso dos"},
		{Start: 1404, End: 1418, Style: "Default", Format: "ass", CleanText: "La próxima batalla será increíble."},
		{Start: 1419, End: 1430, Style: "Default", Format: "ass", CleanText: "¡Hola, soy Son Goku! ¡No te lo pierdas!"},
	}
	ep2 := []SubEvent{
		{Start: 20, End: 55, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Estribillo compartido del opening"},
		{Start: 56, End: 90, Style: "OP", Format: "ass", IsKaraoke: true, CleanText: "Segunda parte compartida"},
		{Start: 1320, End: 1360, Style: "Default", Format: "ass", CleanText: "Canción de cierre verso uno"},
		{Start: 1361, End: 1400, Style: "Default", Format: "ass", CleanText: "Canción de cierre verso dos"},
		{Start: 1404, End: 1418, Style: "Default", Format: "ass", CleanText: "Otro adelanto emocionante."},
		{Start: 1419, End: 1430, Style: "Default", Format: "ass", CleanText: "¡Hola, soy Son Goku! ¡No te lo pierdas!"},
	}

	diags := DiagnoseSeriesSubtitles(episodes, map[int][]SubEvent{1: ep1, 2: ep2}, map[int]SubSourceInfo{
		1: {Origin: "cache", Format: "ass"},
		2: {Origin: "cache", Format: "ass"},
	})

	d1 := diags[1]
	if d1.Op == nil || d1.Op.Start != 0 || d1.Op.End != 90 {
		t.Fatalf("ep1 OP = %+v, want [0, 90] (kWin must not be truncated by partial cWin)", d1.Op)
	}
	if d1.Recap != nil {
		t.Fatalf("ep1 Recap = %+v, want nil (shouted ALL CAPS dialogue must not trigger Recap)", d1.Recap)
	}
	if d1.Preview == nil || d1.Preview.Start != 1404 || d1.Preview.End != 1430 {
		t.Fatalf("ep1 Preview = %+v, want [1404, 1430] (back-expanded to start of preview)", d1.Preview)
	}
	if d1.Ed == nil || d1.Ed.Start != 1320 || d1.Ed.End != 1400 {
		t.Fatalf("ep1 ED = %+v, want [1320, 1400] (must not swallow Preview)", d1.Ed)
	}
}

func TestJapaneseAudioIndex_TitleFallbackOnDualAudio(t *testing.T) {
	data := &ffprobe.ProbeData{
		Streams: []*ffprobe.Stream{
			{CodecType: "video"},
			{CodecType: "audio", Tags: ffprobe.StreamTags{Language: "spa", Title: "Español Latino"}},
			{CodecType: "audio", Tags: ffprobe.StreamTags{Language: "und", Title: "Audio Japonés Original"}},
		},
	}
	if got := japaneseAudioIndex(data); got != 1 {
		t.Fatalf("japaneseAudioIndex = %d, want 1", got)
	}

	_ = context.Background()
}
