package db

import (
	"context"
	"testing"

	"kamehouse/internal/database/models"
	"kamehouse/internal/util"
)

func TestMediaSourcePreferenceRoundTrip(t *testing.T) {
	database, err := NewDatabase(context.Background(), t.TempDir(), "test-source", util.NewLogger())
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() }) // Windows no borra un .db abierto

	prefs, err := database.GetMediaSourcePreferences()
	if err != nil {
		t.Fatalf("GetMediaSourcePreferences: %v", err)
	}
	if len(prefs) != 0 {
		t.Fatalf("sin fila = %v, want empty map", prefs)
	}

	if err := database.Gorm().Create(&models.MediaSourcePreference{MediaID: 10, Source: MediaSourceLocal}).Error; err != nil {
		t.Fatalf("Create(10): %v", err)
	}
	if err := database.Gorm().Create(&models.MediaSourcePreference{MediaID: 20, Source: MediaSourceCloud}).Error; err != nil {
		t.Fatalf("Create(20): %v", err)
	}
	database.currMediaSourcePrefs.Store(nil)

	prefs, err = database.GetMediaSourcePreferences()
	if err != nil {
		t.Fatal(err)
	}
	if len(prefs) != 2 || prefs[10] != MediaSourceLocal || prefs[20] != MediaSourceCloud {
		t.Errorf("prefs = %v", prefs)
	}
}
