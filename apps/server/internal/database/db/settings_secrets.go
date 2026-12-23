package db

import (
	"os"
	"strings"

	"kamehouse/internal/database/models"
)

// unreadableDriveSecrets retiene el texto cifrado original de Google Drive cuando la clave
// actual (ausente o distinta) no puede abrirlo. Evita que guardar cualquier otro ajuste
// sobrescriba en SQLite el secreto cifrado con "".
type unreadableDriveSecrets struct {
	clientSecret string
	refreshToken string
	clientID     string
	wasEnabled   bool
}

// secretKeyFromEnv lee KAMEHOUSE_SECRET_KEY. Vacía: los secretos de Drive se guardan como
// siempre (texto plano). Inválida: la base no se abre y el arranque falla.
func secretKeyFromEnv() ([]byte, error) {
	raw := strings.TrimSpace(os.Getenv("KAMEHOUSE_SECRET_KEY"))
	if raw == "" {
		return nil, nil
	}
	return models.ParseSecretKey(raw)
}

// ClearUnreadableDriveRefreshToken descarta cualquier refresh_token cifrado ilegible retenido
// en memoria cuando el usuario desconecta explícitamente Google Drive.
func (db *Database) ClearUnreadableDriveRefreshToken() {
	db.secretMu.Lock()
	db.unreadableSecrets.refreshToken = ""
	db.unreadableSecrets.wasEnabled = false
	db.secretMu.Unlock()
}

// prepareSettingsSecretsForSave cifra client_secret y refresh_token en la copia que se va a
// persistir, o reinyecta el texto cifrado original si no se pudo descifrar al leer y el
// usuario no ha cambiado ni desconectado las credenciales de Drive.
func (db *Database) prepareSettingsSecretsForSave(s *models.Settings) (func(), error) {
	db.secretMu.Lock()
	prev := db.unreadableSecrets
	db.secretMu.Unlock()

	next := prev
	clientIDChanged := prev.clientID != "" && s.GoogleDrive.ClientID != prev.clientID
	oauthAppReplaced := s.GoogleDrive.ClientSecret != "" || clientIDChanged

	if s.GoogleDrive.ClientSecret != "" {
		if len(db.secretKey) > 0 {
			sealed, err := models.SealSecret(db.secretKey, s.GoogleDrive.ClientSecret)
			if err != nil {
				return nil, err
			}
			s.GoogleDrive.ClientSecret = sealed
		}
		next.clientSecret = ""
		next.clientID = s.GoogleDrive.ClientID
	} else if prev.clientSecret != "" && !clientIDChanged {
		s.GoogleDrive.ClientSecret = prev.clientSecret
	} else {
		next.clientSecret = ""
		next.clientID = s.GoogleDrive.ClientID
	}

	disconnected := prev.wasEnabled && !s.GoogleDrive.Enabled
	if s.GoogleDrive.RefreshToken != "" {
		if len(db.secretKey) > 0 {
			sealed, err := models.SealSecret(db.secretKey, s.GoogleDrive.RefreshToken)
			if err != nil {
				return nil, err
			}
			s.GoogleDrive.RefreshToken = sealed
		}
		next.refreshToken = ""
		next.wasEnabled = s.GoogleDrive.Enabled
	} else if prev.refreshToken != "" && !disconnected && !oauthAppReplaced {
		s.GoogleDrive.RefreshToken = prev.refreshToken
	} else {
		next.refreshToken = ""
		next.wasEnabled = s.GoogleDrive.Enabled
	}

	return func() {
		db.secretMu.Lock()
		db.unreadableSecrets = next
		db.secretMu.Unlock()
	}, nil
}

// openSettingsSecrets descifra los secretos de Drive al leer la fila. Un valor que no descifra
// (clave cambiada o ausente) queda vacío en memoria, se avisa en el log y se retiene su texto
// cifrado crudo para no destruirlo en guardados posteriores de otros ajustes.
func (db *Database) openSettingsSecrets(s *models.Settings) {
	unreadable := unreadableDriveSecrets{
		clientID:   s.GoogleDrive.ClientID,
		wasEnabled: s.GoogleDrive.Enabled,
	}

	if plain, ok := db.openSecret("client_secret", s.GoogleDrive.ClientSecret); ok {
		s.GoogleDrive.ClientSecret = plain
	} else {
		unreadable.clientSecret = s.GoogleDrive.ClientSecret
		s.GoogleDrive.ClientSecret = ""
	}

	if plain, ok := db.openSecret("refresh_token", s.GoogleDrive.RefreshToken); ok {
		s.GoogleDrive.RefreshToken = plain
	} else {
		unreadable.refreshToken = s.GoogleDrive.RefreshToken
		s.GoogleDrive.RefreshToken = ""
	}

	db.secretMu.Lock()
	db.unreadableSecrets = unreadable
	db.secretMu.Unlock()
}

func (db *Database) openSecret(name, stored string) (string, bool) {
	plain, err := models.OpenSecret(db.secretKey, stored)
	if err != nil {
		db.Logger.Warn().Err(err).Str("secreto", name).
			Msg("db: no se pudo descifrar un secreto de Google Drive; revisa KAMEHOUSE_SECRET_KEY y vuelve a conectar Drive")
		return "", false
	}
	return plain, true
}
