package skipdetect

import (
	"context"
	"math/rand"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/rs/zerolog"
)

func TestEpisodeInRange(t *testing.T) {
	cases := []struct {
		spec string
		ep   int
		want bool
	}{
		{"", 5, true},          // vacío = todos
		{"1-101", 50, true},    // dentro del rango
		{"1-101", 101, true},   // borde superior inclusivo
		{"1-101", 102, false},  // fuera
		{"102-153", 102, true}, // borde inferior inclusivo
		{"22", 22, true},       // episodio único
		{"22", 23, false},      // único, no matchea
		{"1, 3-5", 4, true},    // lista con rango
		{"1, 3-5", 2, false},   // hueco en la lista
		{"1, 3-5", 1, true},    // token simple en lista
		{"13-", 12, false},     // rango abierto inferior
		{"13-", 13, true},      // rango abierto desde 13
		{"13-", 200, true},     // rango abierto superior sin tope
		{"13+", 25, true},      // sufijo +
		{"1..12", 12, true},    // separador ..
		{"1..12", 13, false},   // fuera de ..
		{"basura", 7, true},    // no parseable = permisivo (no descarta)
	}
	for _, c := range cases {
		if got := episodeInRange(c.spec, c.ep); got != c.want {
			t.Errorf("episodeInRange(%q, %d) = %v, want %v", c.spec, c.ep, got, c.want)
		}
	}
}

func TestResolveAnimeThemesLookup_DBZKaiSplitMAL(t *testing.T) {
	cases := []struct {
		malID     int
		epNum     int
		wantMALID int
		wantEp    int
	}{
		{6033, 1, 6033, 1},
		{6033, 98, 6033, 98},
		{6033, 99, 22777, 1},
		{6033, 167, 22777, 69},
		{813, 150, 813, 150},
		{225, 41, 225, 41},
	}
	for _, tc := range cases {
		gotMAL, gotEp := resolveAnimeThemesLookup(tc.malID, tc.epNum)
		if gotMAL != tc.wantMALID || gotEp != tc.wantEp {
			t.Errorf("resolveAnimeThemesLookup(%d, %d) = (%d, %d), want (%d, %d)",
				tc.malID, tc.epNum, gotMAL, gotEp, tc.wantMALID, tc.wantEp)
		}
	}
}

type fakeSplitMALClient struct {
	mu           sync.Mutex
	requestedMAL []int
	themesByMAL  map[int][]Theme
}

func (f *fakeSplitMALClient) GetThemesByMALID(_ context.Context, malID int) ([]Theme, error) {
	f.mu.Lock()
	f.requestedMAL = append(f.requestedMAL, malID)
	f.mu.Unlock()
	return f.themesByMAL[malID], nil
}

func (f *fakeSplitMALClient) DownloadAudio(_ context.Context, _ string, destPath string) error {
	if info, err := os.Stat(destPath); err == nil && info.Size() > 0 {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(destPath, []byte("fake-ogg"), 0o644)
}

func TestAnimeThemesScan_KaiSplitMALQueriesBothIDs(t *testing.T) {
	cacheDir := t.TempDir()
	rng := rand.New(rand.NewSource(6033))

	// Build deterministic 90s OP fingerprints for Kai Part 1 (6033) and Final Chapters (22777).
	themeFrames := 720 // ~89s
	op1FP := randFP(rng, themeFrames)
	op2FP := randFP(rng, themeFrames)
	themeDur := float64(themeFrames) * chromaprintHopSeconds

	ep10FP := embed(rng, op1FP, 80, 400)  // OP1 starts at ~9.9s
	ep100FP := embed(rng, op2FP, 40, 400) // OP2 starts at ~5.0s

	// Pre-create theme files so ComputeFileFingerprintCacheKey succeeds without fpcalc.
	dest6033 := filepath.Join(cacheDir, "animethemes", "6033", "OP1.ogg")
	dest22777 := filepath.Join(cacheDir, "animethemes", "22777", "OP1.ogg")
	for _, pair := range []struct {
		p  string
		fp []int
	}{
		{dest6033, op1FP},
		{dest22777, op2FP},
	} {
		if err := os.MkdirAll(filepath.Dir(pair.p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(pair.p, []byte("fake-ogg"), 0o644); err != nil {
			t.Fatal(err)
		}
		key, err := ComputeFileFingerprintCacheKey(pair.p, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := PutCachedFingerprint(cacheDir, key, &CachedFingerprint{Duration: themeDur, Fingerprint: pair.fp}); err != nil {
			t.Fatal(err)
		}
	}

	ep10Path := "gdrive://KAI10/Kai - 010.mkv"
	ep100Path := "gdrive://KAI100/Kai - 100.mkv"
	for _, pair := range []struct {
		p  string
		fp []int
	}{
		{ep10Path, ep10FP},
		{ep100Path, ep100FP},
	} {
		key, err := ComputeFingerprintCacheKey(pair.p, 0, athEpisodeProbeSec, -1)
		if err != nil {
			t.Fatal(err)
		}
		if err := PutCachedFingerprint(cacheDir, key, &CachedFingerprint{Duration: athEpisodeProbeSec, Fingerprint: pair.fp}); err != nil {
			t.Fatal(err)
		}
	}

	client := &fakeSplitMALClient{
		themesByMAL: map[int][]Theme{
			6033:  {{Slug: "OP1", Type: "OP", Episodes: "1-98", AudioURL: "https://a/kai-op1.ogg"}},
			22777: {{Slug: "OP1", Type: "OP", Episodes: "1-69", AudioURL: "https://a/kai-fc-op1.ogg"}},
		},
	}
	logger := zerolog.Nop()
	d := &Detector{
		logger:    &logger,
		cacheDir:  cacheDir,
		athClient: client,
	}

	episodes := []episodeFile{
		{Path: ep10Path, EpisodeNumber: 10, Duration: 1300, AudioIdx: -1},
		{Path: ep100Path, EpisodeNumber: 100, Duration: 1390, AudioIdx: -1},
	}
	res := d.animeThemesScan(context.Background(), "no-fpcalc", 6033, episodes, map[int]bool{10: true, 100: true})

	if len(client.requestedMAL) != 2 || client.requestedMAL[0] != 6033 || client.requestedMAL[1] != 22777 {
		t.Fatalf("requested MAL IDs = %v, want [6033 22777]", client.requestedMAL)
	}
	if r10, ok := res[10]; !ok || r10.OpEnd <= 0 || r10.Source != "animethemes" {
		t.Fatalf("ep 10 result = %+v (ok=%v), want matched animethemes OP", r10, ok)
	}
	if r100, ok := res[100]; !ok || r100.OpEnd <= 0 || r100.Source != "animethemes" {
		t.Fatalf("ep 100 (Final Chapters ep 2) result = %+v (ok=%v), want matched animethemes OP", r100, ok)
	}
}
