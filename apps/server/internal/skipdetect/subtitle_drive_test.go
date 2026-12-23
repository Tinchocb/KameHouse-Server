package skipdetect

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"

	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/mkvsubs"
	"kamehouse/internal/mkvsubs/mkvtest"
	"kamehouse/internal/util"
)

// Un episodio de Drive que la reproducción ya extrajo tiene que encontrar su .ass usando la
// misma clave de caché (MD5 de la ruta gdrive://), sin tocar Drive.
func TestLocateASSFindsDriveSubsExtractedByPlayback(t *testing.T) {
	cacheDir := t.TempDir()
	const drivePath = "gdrive://FILE123/Serie/ep01.mkv"

	dir := videofile.GetFileSubsCacheDir(cacheDir, util.CreateMD5(drivePath))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(dir, "1.jpn.ass")
	if err := os.WriteFile(want, []byte("[Script Info]\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	d := &Detector{cacheDir: cacheDir}
	if got := d.locateASS(drivePath); got != want {
		t.Fatalf("locateASS(drive) = %q, want %q", got, want)
	}
}

// En Drive no se extrae on-demand: ffmpeg tendría que leer el archivo entero. Sin tocar nada,
// debe responder que no.
func TestExtractSubsOnDemandSkipsDrive(t *testing.T) {
	d := &Detector{}
	if d.extractSubsOnDemand(t.Context(), "gdrive://FILE123/Serie/ep01.mkv") {
		t.Fatal("la extracción on-demand no debe correr sobre Drive")
	}
}

func TestPickBestMKVSubtitleTrackWithCues_TieBreakAndSparseForcedPenalty(t *testing.T) {
	// Caso DBZ E153: dos pistas SRT con lang=und y Name="", Track 5 solo tiene 61 cues (forced/songs)
	// y Track 6 tiene 185 cues (diálogo completo) -> debe elegir Track 6.
	undTracks := []*mkvsubs.Track{
		{Number: 5, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/UTF8", Language: "und", Name: ""},
		{Number: 6, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/UTF8", Language: "und", Name: ""},
	}
	picked := pickBestMKVSubtitleTrackWithCues(undTracks, map[uint64]int{5: 61, 6: 185})
	if picked == nil || picked.Number != 6 {
		t.Fatalf("und tie-break picked = %+v, want track 6 (185 cues)", picked)
	}

	// Caso pista spa sin etiquetar como forced (<80 cues) vs pista und del mismo formato (>=120 cues):
	// la penalización por pista escasa debe preferir la pista completa.
	sparseSpaTracks := []*mkvsubs.Track{
		{Number: 3, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/ASS", Language: "spa", Name: "Español"},
		{Number: 4, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/ASS", Language: "und", Name: ""},
	}
	picked = pickBestMKVSubtitleTrackWithCues(sparseSpaTracks, map[uint64]int{3: 45, 4: 185})
	if picked == nil || picked.Number != 4 {
		t.Fatalf("sparse spa vs fuller und picked = %+v, want track 4 (185 cues)", picked)
	}

	// Si ambas pistas tienen >=120 cues (ninguna es escasa), español sigue ganando sobre inglés con más FX.
	fullTracks := []*mkvsubs.Track{
		{Number: 3, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/ASS", Language: "spa", Name: "Español"},
		{Number: 4, Type: mkvsubs.TrackSubtitle, CodecID: "S_TEXT/ASS", Language: "eng", Name: "English"},
	}
	picked = pickBestMKVSubtitleTrackWithCues(fullTracks, map[uint64]int{3: 160, 4: 1800})
	if picked == nil || picked.Number != 3 {
		t.Fatalf("full spa vs full eng picked = %+v, want track 3 (spa)", picked)
	}
}

func TestLoadMKVCuedSubtitles_MultiTrackUndPicksFullerTrack(t *testing.T) {
	sparseEvs := make([]mkvtest.Event, 0, 40)
	for i := 0; i < 40; i++ {
		st := int64(i*3_000 + 1_000)
		sparseEvs = append(sparseEvs, mkvtest.Event{
			StartMs: st, EndMs: st + 1_500, Text: fmt.Sprintf("Forced sign %d", i),
		})
	}
	fullEvs := make([]mkvtest.Event, 0, 140)
	for i := 0; i < 140; i++ {
		st := int64(i*1_000 + 500)
		fullEvs = append(fullEvs, mkvtest.Event{
			StartMs: st, EndMs: st + 800, Text: fmt.Sprintf("Diálogo completo %d", i),
		})
	}

	synth := mkvtest.BuildSynth(mkvtest.SynthOptions{
		Secs:             160,
		VideoBytesPerSec: 16 << 10,
		SubtitleCues:     true,
		Tracks: []mkvtest.SynthTrack{
			{Kind: mkvtest.KindVideo},
			{Kind: mkvtest.KindAudio},
			{Kind: mkvtest.KindSRT, Lang: "und", Name: "", Events: sparseEvs},
			{Kind: mkvtest.KindSRT, Lang: "und", Name: "", Events: fullEvs},
		},
	})

	d := &Detector{}
	d.SetMKVSourceOpener(func(_ context.Context, _ string) (mkvsubs.Source, io.Closer, error) {
		return mkvsubs.BytesSource(synth.Bytes), nil, nil
	})

	evs, info := d.loadEpisodeSubtitles(context.Background(), episodeFile{
		Path:          "gdrive://FILE153/ep153.mkv",
		EpisodeNumber: 153,
		Duration:      160,
	}, nil)
	if info.Origin != "mkv-cued" || info.Format != "srt" {
		t.Fatalf("info = %+v, want origin=mkv-cued format=srt", info)
	}
	if len(evs) != len(fullEvs) {
		t.Fatalf("loaded %d events, want %d from fuller und track", len(evs), len(fullEvs))
	}
}
