package videofile

import (
	"context"
	"testing"
	"time"

	"kamehouse/internal/util/filecache"

	"github.com/rs/zerolog"
	"gopkg.in/vansante/go-ffprobe.v2"
)

func TestClassifyChapterName_ColdOpenBeforeOpening(t *testing.T) {
	if got := ClassifyChapterName("Cold Opening"); got != "prologue" {
		t.Fatalf("ClassifyChapterName('Cold Opening') = %q, want 'prologue'", got)
	}
	if got := ClassifyChapterName("Opening Theme"); got != "opening" {
		t.Fatalf("ClassifyChapterName('Opening Theme') = %q, want 'opening'", got)
	}
}

func TestFfprobeChaptersSortedAndClamped(t *testing.T) {
	raw := []*ffprobe.Chapter{
		{StartTimeSeconds: 90, EndTimeSeconds: 0, TagList: ffprobe.Tags{"title": "Episode"}},
		{StartTimeSeconds: -2, EndTimeSeconds: 0, TagList: ffprobe.Tags{"title": "OP"}},
		{StartTimeSeconds: 1350, EndTimeSeconds: 1500, TagList: ffprobe.Tags{"title": "ED"}},
	}
	got := normalizeFfprobeChapters(raw, 1440)
	if len(got) != 3 {
		t.Fatalf("chapters = %d, want 3", len(got))
	}
	if got[0].Name != "OP" || got[0].StartTime != 0 || got[0].EndTime != 90 || got[0].Type != "opening" {
		t.Errorf("ch0 = %+v, want OP [0, 90]", got[0])
	}
	if got[1].Name != "Episode" || got[1].StartTime != 90 || got[1].EndTime != 1350 {
		t.Errorf("ch1 = %+v, want Episode [90, 1350]", got[1])
	}
	if got[2].Name != "ED" || got[2].StartTime != 1350 || got[2].EndTime != 1440 || got[2].Type != "ending" {
		t.Errorf("ch2 = %+v, want ED [1350, 1440]", got[2])
	}
}

func TestNormalizeFfprobeChapters_DuplicateStartAndShortStubs(t *testing.T) {
	t.Run("DBS E110 duplicate-start zero-length Intro before OP 02", func(t *testing.T) {
		raw := []*ffprobe.Chapter{
			{StartTimeSeconds: 0.0, EndTimeSeconds: 0.0, TagList: ffprobe.Tags{"title": "Intro"}},
			{StartTimeSeconds: 0.0, EndTimeSeconds: 84.62, TagList: ffprobe.Tags{"title": "OP 02"}},
			{StartTimeSeconds: 84.62, EndTimeSeconds: 1279.64, TagList: ffprobe.Tags{"title": "Parte A"}},
			{StartTimeSeconds: 1279.64, EndTimeSeconds: 1339.70, TagList: ffprobe.Tags{"title": "ED 10"}},
			{StartTimeSeconds: 1339.70, EndTimeSeconds: 1370.70, TagList: ffprobe.Tags{"title": "Adelanto"}},
		}
		got := normalizeFfprobeChapters(raw, 1371.51)
		if len(got) != 4 {
			t.Fatalf("chapters = %d (%+v), want 4 (Intro stub dropped)", len(got), got)
		}
		if got[0].Name != "OP 02" || got[0].StartTime != 0 || got[0].EndTime != 84.62 || got[0].Type != "opening" {
			t.Errorf("ch0 = %+v, want OP 02 [0, 84.62] opening", got[0])
		}
		if got[3].Name != "Adelanto" || got[3].Type != "preview" {
			t.Errorf("ch3 = %+v, want Adelanto preview", got[3])
		}
	})

	t.Run("DBS E111 30ms Intro stub dropped", func(t *testing.T) {
		raw := []*ffprobe.Chapter{
			{StartTimeSeconds: 0.0, EndTimeSeconds: 0.03, TagList: ffprobe.Tags{"title": "Intro"}},
			{StartTimeSeconds: 0.03, EndTimeSeconds: 85.12, TagList: ffprobe.Tags{"title": "OP 02"}},
			{StartTimeSeconds: 85.12, EndTimeSeconds: 1280.14, TagList: ffprobe.Tags{"title": "Parte A"}},
			{StartTimeSeconds: 1280.14, EndTimeSeconds: 1340.20, TagList: ffprobe.Tags{"title": "ED 10"}},
			{StartTimeSeconds: 1340.20, EndTimeSeconds: 1371.20, TagList: ffprobe.Tags{"title": "Adelanto"}},
		}
		got := normalizeFfprobeChapters(raw, 1372.01)
		if len(got) != 4 {
			t.Fatalf("chapters = %d (%+v), want 4 (30ms Intro stub dropped)", len(got), got)
		}
		if got[0].Name != "OP 02" || got[0].StartTime != 0.03 || got[0].EndTime != 85.12 {
			t.Errorf("ch0 = %+v, want OP 02 [0.03, 85.12]", got[0])
		}
	})

	t.Run("near-duplicate start within 50ms does not expand to duration", func(t *testing.T) {
		raw := []*ffprobe.Chapter{
			{StartTimeSeconds: 0.0, EndTimeSeconds: 0.0, TagList: ffprobe.Tags{"title": "Intro"}},
			{StartTimeSeconds: 0.04, EndTimeSeconds: 90.0, TagList: ffprobe.Tags{"title": "OP"}},
			{StartTimeSeconds: 90.0, EndTimeSeconds: 1350.0, TagList: ffprobe.Tags{"title": "Episode"}},
		}
		got := normalizeFfprobeChapters(raw, 1440)
		if len(got) != 2 {
			t.Fatalf("chapters = %d (%+v), want 2", len(got), got)
		}
		if got[0].Name != "OP" {
			t.Errorf("ch0 = %+v, want OP", got[0])
		}
	})
}

func TestRepairCachedChapters(t *testing.T) {
	t.Run("DBS E110 full-episode Intro stub and legacy Adelanto", func(t *testing.T) {
		mi := &MediaInfo{
			Duration: 1371.51,
			Chapters: []Chapter{
				{StartTime: 0, EndTime: 1371.51, Name: "Intro", Type: "opening"},
				{StartTime: 0, EndTime: 84.62, Name: "OP 02", Type: "opening"},
				{StartTime: 84.62, EndTime: 1279.64, Name: "Parte A", Type: "general"},
				{StartTime: 1279.64, EndTime: 1339.70, Name: "ED 10", Type: "ending"},
				{StartTime: 1339.70, EndTime: 1370.70, Name: "Adelanto", Type: "general"},
			},
		}
		repairCachedChapters(mi)
		if len(mi.Chapters) != 4 {
			t.Fatalf("chapters = %d (%+v), want 4", len(mi.Chapters), mi.Chapters)
		}
		if mi.Chapters[0].Name != "OP 02" || mi.Chapters[0].EndTime != 84.62 {
			t.Errorf("ch0 = %+v, want OP 02 [0, 84.62]", mi.Chapters[0])
		}
		if mi.Chapters[3].Name != "Adelanto" || mi.Chapters[3].Type != "preview" {
			t.Errorf("ch3 = %+v, want Adelanto reclassified as preview", mi.Chapters[3])
		}
	})

	t.Run("DBS E111 30ms Intro stub and legacy Adelanto", func(t *testing.T) {
		mi := &MediaInfo{
			Duration: 1372.01,
			Chapters: []Chapter{
				{StartTime: 0, EndTime: 0.03, Name: "Intro", Type: "opening"},
				{StartTime: 0.03, EndTime: 85.12, Name: "OP 02", Type: "opening"},
				{StartTime: 1340.20, EndTime: 1371.20, Name: "Adelanto", Type: "general"},
			},
		}
		repairCachedChapters(mi)
		if len(mi.Chapters) != 2 {
			t.Fatalf("chapters = %d (%+v), want 2", len(mi.Chapters), mi.Chapters)
		}
		if mi.Chapters[0].Name != "OP 02" || mi.Chapters[1].Type != "preview" {
			t.Errorf("unexpected chapters: %+v", mi.Chapters)
		}
	})

	t.Run("single full-episode chapter preserved", func(t *testing.T) {
		mi := &MediaInfo{
			Duration: 1371.51,
			Chapters: []Chapter{
				{StartTime: 0, EndTime: 1371.51, Name: "Episode 1", Type: "general"},
			},
		}
		repairCachedChapters(mi)
		if len(mi.Chapters) != 1 || mi.Chapters[0].Name != "Episode 1" {
			t.Fatalf("single full-episode chapter should not be dropped: %+v", mi.Chapters)
		}
	})

	t.Run("GetInfoContext sanitizes 30-day cached entry on read", func(t *testing.T) {
		fc, err := filecache.NewCacher(t.TempDir())
		if err != nil {
			t.Fatalf("NewCacher: %v", err)
		}
		nop := zerolog.Nop()
		ext := NewMediaInfoExtractor(fc, &nop)
		defer ext.Close()

		remotePath := "http://127.0.0.1:43211/api/v1/drive/play?fileId=dbs110&ext=mkv"
		hash, err := GetHashFromPath(remotePath)
		if err != nil {
			t.Fatalf("GetHashFromPath: %v", err)
		}
		cached := &MediaInfo{
			Sha:      hash,
			Path:     remotePath,
			Duration: 1371.51,
			Chapters: []Chapter{
				{StartTime: 0, EndTime: 1371.51, Name: "Intro", Type: "opening"},
				{StartTime: 0, EndTime: 84.62, Name: "OP 02", Type: "opening"},
				{StartTime: 1339.70, EndTime: 1370.70, Name: "Adelanto", Type: "general"},
			},
		}
		bucket := filecache.NewBucket(MediaInfoBucketName, 30*24*time.Hour)
		if err := fc.Set(bucket, hash, cached); err != nil {
			t.Fatalf("cache Set: %v", err)
		}

		got, err := ext.GetInfoContext(context.Background(), "", remotePath)
		if err != nil {
			t.Fatalf("GetInfoContext: %v", err)
		}
		if len(got.Chapters) != 2 {
			t.Fatalf("cached chapters = %d (%+v), want 2", len(got.Chapters), got.Chapters)
		}
		if got.Chapters[0].Name != "OP 02" || got.Chapters[1].Type != "preview" {
			t.Errorf("unexpected repaired cached chapters: %+v", got.Chapters)
		}
	})
}
