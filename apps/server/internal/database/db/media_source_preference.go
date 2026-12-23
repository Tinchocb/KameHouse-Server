package db

import (
	"kamehouse/internal/database/models"
)

// Orígenes de reproducción de una serie. "auto" no se persiste: es la ausencia
// de fila.
const (
	MediaSourceAuto  = "auto"
	MediaSourceLocal = "local"
	MediaSourceCloud = "cloud"
)

// GetMediaSourcePreferences devuelve mediaID -> origen de las series con
// preferencia fija. Un mapa vacío significa "todas en automático".
func (db *Database) GetMediaSourcePreferences() (map[int]string, error) {
	if cached := db.currMediaSourcePrefs.Load(); cached != nil {
		return *cached, nil
	}
	var rows []models.MediaSourcePreference
	if err := db.gormdb.Find(&rows).Error; err != nil {
		return map[int]string{}, err
	}
	out := make(map[int]string, len(rows))
	for _, r := range rows {
		out[r.MediaID] = r.Source
	}
	db.currMediaSourcePrefs.Store(&out)
	return out, nil
}
