package db

import (
	"context"
	"testing"
	"time"

	"kamehouse/internal/database/models"
	"kamehouse/internal/database/models/dto"
	"kamehouse/internal/util"
)

// resetPurgeFlag deshace la marca de la migración one-shot, que ya corrió cuando
// NewDatabase ejecutó las migraciones sobre la DB vacía.
func resetPurgeFlag(t *testing.T, d *Database) {
	t.Helper()
	if err := UpsertMetadataCache(d, "migrations", "purge_edless_animethemes_skip_times_v1", false, 0); err != nil {
		t.Fatalf("no se pudo resetear el flag de la migración: %v", err)
	}
}

func sourcesFor(t *testing.T, d *Database) map[string]int {
	t.Helper()
	var rows []models.EpisodeSkipTime
	if err := d.Gorm().Find(&rows).Error; err != nil {
		t.Fatalf("no se pudieron leer los skip times: %v", err)
	}
	out := map[string]int{}
	for _, r := range rows {
		out[r.Source]++
	}
	return out
}

func TestPurgeEdlessAnimeThemesSkipTimes(t *testing.T) {
	logger := util.NewLogger()
	database, err := NewDatabase(context.Background(), t.TempDir(), "purge_edless_test", logger)
	if err != nil {
		t.Fatalf("no se pudo crear la DB de prueba: %v", err)
	}
	defer database.Close()

	rows := []models.EpisodeSkipTime{
		// Rotas por el bug del -length: animethemes con OP pero sin ED.
		{MediaID: 1, EpisodeNumber: 1, OpStart: 10, OpEnd: 100, EdOffset: 0, Source: "animethemes"},
		{MediaID: 1, EpisodeNumber: 2, OpStart: 10, OpEnd: 100, EdOffset: 0, Source: "animethemes"},
		// Sana: animethemes con ED detectado. NO se toca.
		{MediaID: 1, EpisodeNumber: 3, OpStart: 10, OpEnd: 100, EdOffset: 1351, EdEnd: 1411, Source: "animethemes"},
		// Otras fuentes sin ED: no las escribió el bug. NO se tocan.
		{MediaID: 1, EpisodeNumber: 4, OpStart: 10, OpEnd: 100, EdOffset: 0, Source: "manual"},
		{MediaID: 1, EpisodeNumber: 5, OpStart: 10, OpEnd: 100, EdOffset: 0, Source: "aniskip"},
		{MediaID: 1, EpisodeNumber: 6, OpStart: 10, OpEnd: 100, EdOffset: 0, Source: "fpcross"},
	}
	if err := database.Gorm().Create(&rows).Error; err != nil {
		t.Fatalf("no se pudieron insertar las filas de prueba: %v", err)
	}

	resetPurgeFlag(t, database)
	purgeEdlessAnimeThemesSkipTimes(database, logger)

	got := sourcesFor(t, database)
	want := map[string]int{
		"animethemes": 1, // solo sobrevive la que tiene ED
		"manual":      1,
		"aniskip":     1,
		"fpcross":     1,
	}
	for src, n := range want {
		if got[src] != n {
			t.Errorf("source %q: quedaron %d filas, se esperaban %d", src, got[src], n)
		}
	}
	if len(got) != len(want) {
		t.Errorf("fuentes inesperadas tras la purga: %v", got)
	}
}

// La migración es one-shot: una vez marcada, no debe volver a borrar. Si no,
// los episodios que legítimamente no tienen ED se re-escanearían en cada
// arranque para siempre.
func TestPurgeEdlessAnimeThemesSkipTimesIsOneShot(t *testing.T) {
	logger := util.NewLogger()
	database, err := NewDatabase(context.Background(), t.TempDir(), "purge_edless_oneshot_test", logger)
	if err != nil {
		t.Fatalf("no se pudo crear la DB de prueba: %v", err)
	}
	defer database.Close()

	resetPurgeFlag(t, database)
	purgeEdlessAnimeThemesSkipTimes(database, logger) // marca la migración como hecha

	// Un episodio que de verdad no tiene ED, escrito por el detector ya arreglado.
	row := models.EpisodeSkipTime{
		MediaID: 2, EpisodeNumber: 1, OpStart: 10, OpEnd: 100, EdOffset: 0, Source: "animethemes",
	}
	if err := database.Gorm().Create(&row).Error; err != nil {
		t.Fatalf("no se pudo insertar la fila: %v", err)
	}

	purgeEdlessAnimeThemesSkipTimes(database, logger)

	if n := sourcesFor(t, database)["animethemes"]; n != 1 {
		t.Errorf("la migración volvió a purgar tras estar marcada: quedaron %d filas, se esperaba 1", n)
	}
}

func TestPurgeStaleAutoSkipTimesV2(t *testing.T) {
	logger := util.NewLogger()
	database, err := NewDatabase(context.Background(), t.TempDir(), "purge_auto_v2_test", logger)
	if err != nil {
		t.Fatalf("no se pudo crear la DB de prueba: %v", err)
	}
	defer database.Close()

	rows := []models.EpisodeSkipTime{
		{MediaID: 1, EpisodeNumber: 1, OpStart: 5, OpEnd: 90, EdOffset: 1350, EdEnd: 1430, Source: "animethemes"},
		{MediaID: 1, EpisodeNumber: 2, OpStart: 5, OpEnd: 90, EdOffset: 1350, EdEnd: 1430, Source: "fpcross"},
		{MediaID: 1, EpisodeNumber: 3, OpStart: 5, OpEnd: 90, EdOffset: 1350, EdEnd: 1430, Source: "subtitle"},
		{MediaID: 1, EpisodeNumber: 4, OpStart: 5, OpEnd: 90, Source: "propagated"},
		{MediaID: 1, EpisodeNumber: 5, OpStart: 5, OpEnd: 90, Source: "heuristic"},
		{MediaID: 1, EpisodeNumber: 6, OpStart: 10, OpEnd: 100, Source: "manual"},
		{MediaID: 1, EpisodeNumber: 7, OpStart: 10, OpEnd: 100, Source: "aniskip"},
	}
	if err := database.Gorm().Create(&rows).Error; err != nil {
		t.Fatalf("no se pudieron insertar las filas de prueba: %v", err)
	}

	if err := UpsertMetadataCache(database, "migrations", "purge_auto_skip_times_v2", false, 0); err != nil {
		t.Fatalf("reset flag: %v", err)
	}
	purgeStaleAutoSkipTimesV2(database, logger)

	got := sourcesFor(t, database)
	if got["manual"] != 1 || got["aniskip"] != 1 || len(got) != 2 {
		t.Fatalf("fuentes tras purge v2 = %v, want only manual:1, aniskip:1", got)
	}

	// Verificar one-shot: una fila animethemes escrita después NO se vuelve a purgar.
	if err := database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID: 2, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, EdOffset: 1350, EdEnd: 1440, Source: "animethemes",
	}).Error; err != nil {
		t.Fatalf("insert post-migration row: %v", err)
	}
	purgeStaleAutoSkipTimesV2(database, logger)
	if gotAfter := sourcesFor(t, database); gotAfter["animethemes"] != 1 {
		t.Fatalf("la migración v2 no fue one-shot: %v", gotAfter)
	}
}

func TestPurgeStaleAutoSkipTimesV3(t *testing.T) {
	logger := util.NewLogger()
	database, err := NewDatabase(context.Background(), t.TempDir(), "purge_auto_v3_test", logger)
	if err != nil {
		t.Fatalf("no se pudo crear la DB de prueba: %v", err)
	}
	defer database.Close()
	if database.migrationsDone != nil {
		<-database.migrationsDone
	}

	// Seed local files with known durations (including Kai E013: 1281.3s).
	lfs := []*dto.LocalFile{
		{
			Path:    "gdrive://kai13/Kai - 13.mkv",
			Name:    "Kai - 13.mkv",
			MediaID: 61709,
			Metadata: &dto.LocalFileMetadata{
				Episode:  13,
				Episodes: []int{13},
				Type:     dto.LocalFileTypeMain,
			},
			TechnicalInfo: &dto.FileTechnicalInfo{
				Duration: time.Duration(1281.3 * float64(time.Second)),
			},
		},
		{
			Path:    "gdrive://dbz10/DBZ - 10.mkv",
			Name:    "DBZ - 10.mkv",
			MediaID: 12971,
			Metadata: &dto.LocalFileMetadata{
				Episode:  10,
				Episodes: []int{10},
				Type:     dto.LocalFileTypeMain,
			},
			TechnicalInfo: &dto.FileTechnicalInfo{
				Duration: time.Duration(1470.0 * float64(time.Second)),
			},
		},
		{
			Path:    "gdrive://daima1/Daima - 01.mkv",
			Name:    "Daima - 01.mkv",
			MediaID: 236994,
			Metadata: &dto.LocalFileMetadata{
				Episode:  1,
				Episodes: []int{1},
				Type:     dto.LocalFileTypeMain,
			},
			TechnicalInfo: &dto.FileTechnicalInfo{
				Duration: time.Duration(1916.0 * float64(time.Second)),
			},
		},
	}
	if err := UpsertLocalFileRelationalBatch(database, lfs); err != nil {
		t.Fatalf("upsert local files: %v", err)
	}

	rows := []models.EpisodeSkipTime{
		// Auto low-conf sources -> MUST be deleted.
		{MediaID: 1, EpisodeNumber: 1, OpStart: 5, OpEnd: 90, EdOffset: 1350, EdEnd: 1430, Source: "subtitle"},
		{MediaID: 1, EpisodeNumber: 2, OpStart: 5, OpEnd: 90, EdOffset: 1350, EdEnd: 1430, Source: "fpcross"},
		{MediaID: 1, EpisodeNumber: 3, OpStart: 5, OpEnd: 90, Source: "propagated"},
		{MediaID: 1, EpisodeNumber: 4, OpStart: 5, OpEnd: 90, Source: "heuristic"},
		// Protected sources -> MUST survive.
		{MediaID: 1, EpisodeNumber: 5, OpStart: 10, OpEnd: 100, EdOffset: 1350, EdEnd: 1440, Source: "manual"},
		{MediaID: 1, EpisodeNumber: 6, OpStart: 10, OpEnd: 100, EdOffset: 1350, EdEnd: 1440, Source: "animethemes"},
		// Valid aniskip rows -> MUST survive (including ed_offset=0 to be enriched, and long Daima ep within known dur).
		{MediaID: 12971, EpisodeNumber: 10, OpStart: 0, OpEnd: 90, EdOffset: 1350, EdEnd: 1440, PreviewStart: 1445, PreviewEnd: 1468, Source: "aniskip"},
		{MediaID: 12971, EpisodeNumber: 11, OpStart: 0, OpEnd: 90, EdOffset: 0, EdEnd: 0, Source: "aniskip"},
		{MediaID: 236994, EpisodeNumber: 1, OpStart: 15, OpEnd: 105, EdOffset: 1800, EdEnd: 1890, Source: "aniskip"},
		// Corrupt aniskip rows -> MUST be deleted:
		// (a) Kai E013: ed_offset 1291 >= known duration 1281.3
		{MediaID: 61709, EpisodeNumber: 13, OpStart: 0, OpEnd: 90, EdOffset: 1291, EdEnd: 1366, Source: "aniskip"},
		// (b) Super E003 / DBZ E061: ed_end overlaps preview_start (1386 > 1357.6 + 2)
		{MediaID: 62715, EpisodeNumber: 3, OpStart: 0, OpEnd: 90, EdOffset: 1296, EdEnd: 1386, PreviewStart: 1357.6, PreviewEnd: 1383.2, Source: "aniskip"},
		// (c) Unknown duration and ed_offset >= 1480
		{MediaID: 99999, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, EdOffset: 1490, EdEnd: 1580, Source: "aniskip"},
	}
	if err := database.Gorm().Create(&rows).Error; err != nil {
		t.Fatalf("insert test rows: %v", err)
	}

	if err := UpsertMetadataCache(database, "migrations", "purge_auto_skip_times_v3", false, 0); err != nil {
		t.Fatalf("reset v3 flag: %v", err)
	}
	purgeStaleAutoSkipTimesV3(database, logger)

	var remaining []models.EpisodeSkipTime
	if err := database.Gorm().Order("media_id, episode_number").Find(&remaining).Error; err != nil {
		t.Fatalf("read remaining rows: %v", err)
	}

	got := sourcesFor(t, database)
	if got["manual"] != 1 || got["animethemes"] != 1 || got["aniskip"] != 3 || len(got) != 3 {
		t.Fatalf("fuentes tras purge v3 = %v (rows=%+v), want manual:1, animethemes:1, aniskip:3", got, remaining)
	}
	for _, r := range remaining {
		if r.MediaID == 61709 || r.MediaID == 62715 || r.MediaID == 99999 {
			t.Errorf("fila aniskip corrupta no fue purgada: %+v", r)
		}
	}

	// Verificar one-shot: una fila subtitle escrita después NO se vuelve a purgar.
	if err := database.Gorm().Create(&models.EpisodeSkipTime{
		MediaID: 2, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, EdOffset: 1350, EdEnd: 1440, Source: "subtitle",
	}).Error; err != nil {
		t.Fatalf("insert post-migration row: %v", err)
	}
	purgeStaleAutoSkipTimesV3(database, logger)
	if gotAfter := sourcesFor(t, database); gotAfter["subtitle"] != 1 {
		t.Fatalf("la migración v3 no fue one-shot: %v", gotAfter)
	}
}

func TestPurgeStaleAutoSkipTimesV4(t *testing.T) {
	logger := util.NewLogger()
	database, err := NewDatabase(context.Background(), t.TempDir(), "purge_auto_v4_test", logger)
	if err != nil {
		t.Fatalf("no se pudo crear la DB de prueba: %v", err)
	}
	defer database.Close()
	if database.migrationsDone != nil {
		<-database.migrationsDone
	}

	rows := []models.EpisodeSkipTime{
		// Auto & community aniskip sources -> MUST be deleted by v4.
		{MediaID: 12609, EpisodeNumber: 1, OpStart: 0, OpEnd: 90, Source: "subtitle"},
		{MediaID: 12971, EpisodeNumber: 2, OpStart: 0, OpEnd: 105, EdOffset: 1352, EdEnd: 1450, Source: "fpcross"},
		{MediaID: 12971, EpisodeNumber: 3, OpStart: 0, OpEnd: 105, Source: "propagated"},
		{MediaID: 12609, EpisodeNumber: 4, OpStart: 0, OpEnd: 90, Source: "heuristic"},
		{MediaID: 12971, EpisodeNumber: 244, OpStart: 0, OpEnd: 176.7, EdOffset: 1381.87, EdEnd: 1479.87, Source: "aniskip"},
		{MediaID: 62715, EpisodeNumber: 110, OpStart: 5, OpEnd: 95, Source: "aniskip"},
		// Protected sources -> MUST survive.
		{MediaID: 12971, EpisodeNumber: 10, OpStart: 0, OpEnd: 105, EdOffset: 1352, EdEnd: 1450, Source: "manual"},
		{MediaID: 12971, EpisodeNumber: 11, OpStart: 0, OpEnd: 105, EdOffset: 1352, EdEnd: 1450, Source: "animethemes"},
	}
	if err := database.Gorm().Create(&rows).Error; err != nil {
		t.Fatalf("insert test rows: %v", err)
	}

	if err := UpsertMetadataCache(database, "migrations", "purge_auto_skip_times_v4", false, 0); err != nil {
		t.Fatalf("reset v4 flag: %v", err)
	}
	purgeStaleAutoSkipTimesV4(database, logger)

	got := sourcesFor(t, database)
	if got["manual"] != 1 || got["animethemes"] != 1 || len(got) != 2 {
		t.Fatalf("fuentes tras purge v4 = %v, want only manual:1, animethemes:1", got)
	}

	// Verificar one-shot: nuevas filas subtitle y aniskip escritas después NO se vuelven a purgar.
	postRows := []models.EpisodeSkipTime{
		{MediaID: 12971, EpisodeNumber: 20, OpStart: 0, OpEnd: 105, Source: "subtitle"},
		{MediaID: 62715, EpisodeNumber: 21, OpStart: 0, OpEnd: 85, Source: "aniskip"},
	}
	if err := database.Gorm().Create(&postRows).Error; err != nil {
		t.Fatalf("insert post-migration rows: %v", err)
	}
	purgeStaleAutoSkipTimesV4(database, logger)
	gotAfter := sourcesFor(t, database)
	if gotAfter["subtitle"] != 1 || gotAfter["aniskip"] != 1 {
		t.Fatalf("la migración v4 no fue one-shot: %v", gotAfter)
	}
}
