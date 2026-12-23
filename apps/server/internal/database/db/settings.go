package db

import (
	"context"
	"errors"
	"fmt"
	"kamehouse/internal/database/models"

	"gorm.io/gorm"
)

func (db *Database) UpsertSettings(settings *models.Settings) (*models.Settings, error) {

	// Save (UPDATE de todas las columnas, INSERT si la fila no existe), como
	// UpsertTheme: Create+OnConflict reemplaza los valores cero por el `default`
	// del tag GORM, así que autoDisableSubtitlesWhenDubbed=false (default:true)
	// nunca se guardaba y el interruptor volvía a encenderse al recargar.
	// Los secretos de Drive se cifran sobre una copia: el puntero del caller y la caché
	// conservan el texto claro, y solo la fila guardada lleva el valor cifrado. Si había
	// secretos cifrados que no pudieron abrirse con la clave actual, se preservan salvo
	// reemplazo o desconexión explícita.
	stored := *settings
	commitSecrets, err := db.prepareSettingsSecretsForSave(&stored)
	if err != nil {
		return nil, err
	}
	err = db.gormdb.Save(&stored).Error
	settings.ID, settings.CreatedAt, settings.UpdatedAt = stored.ID, stored.CreatedAt, stored.UpdatedAt

	if err != nil {
		db.Logger.Error().Err(err).Msg("db: Failed to save settings in the database")
		return nil, err
	}
	commitSecrets()

	db.currSettings.Store(settings)
	db.currLibraryPaths.Store(nil)

	db.Logger.Debug().Msg("db: Settings saved")
	return settings, nil

}

// SettingsOverride aplica overrides (variables de entorno) a una COPIA de los
// ajustes guardados.
type SettingsOverride func(*models.Settings)

// effectiveSettings liga los ajustes con overrides a la fila guardada de la que
// salieron: si esa fila cambia (Upsert, recarga), el resultado se recalcula.
type effectiveSettings struct {
	base *models.Settings
	eff  *models.Settings
}

// SetSettingsOverride registra los overrides de entorno que GetSettings aplica.
func (db *Database) SetSettingsOverride(fn SettingsOverride) {
	if fn == nil {
		db.settingsOverride.Store(nil)
	} else {
		db.settingsOverride.Store(&fn)
	}
	db.effSettings.Store(nil)
	db.currLibraryPaths.Store(nil)
}

// GetSettings devuelve los ajustes EFECTIVOS: los guardados más los overrides de
// entorno. Es de solo lectura (puntero compartido). Quien va a modificar y
// guardar tiene que partir de GetStoredSettings: si no, los valores del entorno
// terminan persistidos en la base como si el usuario los hubiera escrito.
func (db *Database) GetSettings() (*models.Settings, error) {
	stored, err := db.GetStoredSettings()
	if err != nil {
		return nil, err
	}
	ov := db.settingsOverride.Load()
	if ov == nil {
		return stored, nil
	}
	if e := db.effSettings.Load(); e != nil && e.base == stored {
		return e.eff, nil
	}
	cp := *stored
	(*ov)(&cp)
	db.effSettings.Store(&effectiveSettings{base: stored, eff: &cp})
	return &cp, nil
}

// GetStoredSettings devuelve los ajustes tal como están guardados (sin overrides
// de entorno). Es el punto de partida para modificar y guardar: hacerlo sobre una
// copia, nunca sobre el puntero devuelto (compartido).
func (db *Database) GetStoredSettings() (*models.Settings, error) {

	if cached := db.currSettings.Load(); cached != nil {
		return cached, nil
	}

	var settings models.Settings
	err := db.gormdb.First(&settings, 1).Error
	if err == nil {
		db.openSettingsSecrets(&settings)
	}

	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			settings.ID = 1
			// Primer arranque: el asistente inicial queda pendiente hasta que se guarde.
			settings.SetupPending = true
			// Defaults para columnas nuevas en fila recién creada.
			if settings.Library.PreferredAudioProfile == "" {
				settings.Library.PreferredAudioProfile = "latino"
			}
			settings.Library.AutoDisableSubtitlesWhenDubbed = true
			if err := db.gormdb.Create(&settings).Error; err != nil {
				return nil, fmt.Errorf("db: creating default settings: %w", err)
			}
			db.currSettings.Store(&settings)
			return &settings, nil
		}
		return nil, err
	}
	db.currSettings.Store(&settings)
	return &settings, nil
}

//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

func (db *Database) GetAllLibraryPathsFromSettings() ([]string, error) {
	if cached := db.currLibraryPaths.Load(); cached != nil {
		return *cached, nil
	}
	settings, err := db.GetSettings()
	if err != nil {
		return []string{}, err
	}
	paths := settings.Library.GetAllPaths()
	db.currLibraryPaths.Store(&paths)
	return paths, nil
}

//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

func (db *Database) UpsertMediastreamSettings(settings *models.MediastreamSettings) (*models.MediastreamSettings, error) {
	db.mediastreamSettingsMu.Lock()
	defer db.mediastreamSettingsMu.Unlock()

	// Save y no Create+OnConflict: ver UpsertSettings (autoGovernorEnabled=false
	// con default:true volvía a true).
	err := db.gormdb.Save(settings).Error

	if err != nil {
		db.Logger.Error().Err(err).Msg("db: Failed to save media streaming settings in the database")
		return nil, err
	}

	db.currMediastreamSettings.Store(settings)

	db.Logger.Debug().Msg("db: Media streaming settings saved")
	return settings, nil

}

func (db *Database) GetMediastreamSettings() (*models.MediastreamSettings, bool) {
	db.mediastreamSettingsMu.Lock()
	defer db.mediastreamSettingsMu.Unlock()

	if cached := db.currMediastreamSettings.Load(); cached != nil {
		return cached, true
	}

	var settings models.MediastreamSettings
	err := db.gormdb.Where("id = ?", 1).First(&settings).Error

	if err != nil {
		return nil, false
	}
	db.currMediastreamSettings.Store(&settings)
	return &settings, true
}

// SetTranscodeEnabled changes only the requested column and publishes a fresh
// snapshot after commit. It cannot revert other streaming policies from a stale copy.
func (db *Database) SetTranscodeEnabled(ctx context.Context, enabled bool) error {
	db.mediastreamSettingsMu.Lock()
	defer db.mediastreamSettingsMu.Unlock()
	var next models.MediastreamSettings
	err := db.gormdb.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		result := tx.Model(&models.MediastreamSettings{}).Where("id = ?", 1).Update("transcode_enabled", enabled)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return gorm.ErrRecordNotFound
		}
		return tx.First(&next, 1).Error
	})
	if err == nil {
		db.currMediastreamSettings.Store(&next)
	}
	return err
}

//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////
