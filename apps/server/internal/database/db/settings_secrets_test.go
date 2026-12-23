package db

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"

	"github.com/rs/zerolog"

	"kamehouse/internal/database/models"
)

// secretTestKeyB64 devuelve una KAMEHOUSE_SECRET_KEY válida (32 bytes) para los tests.
func secretTestKeyB64(filler string) string {
	return base64.StdEncoding.EncodeToString([]byte(strings.Repeat(filler, 32)))
}

// openSecretTestDB abre una base temporal con la clave indicada en el entorno ("" = sin cifrado).
func openSecretTestDB(t *testing.T, keyB64 string) *Database {
	t.Helper()
	t.Setenv("KAMEHOUSE_SECRET_KEY", keyB64)
	logger := zerolog.Nop()
	d, err := NewDatabase(context.Background(), t.TempDir(), "secrets", &logger)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	t.Cleanup(func() { _ = d.Close() })
	return d
}

// rawDriveSecrets lee los secretos tal como están en la fila, sin caché ni descifrado.
func rawDriveSecrets(t *testing.T, d *Database) (clientSecret, refreshToken string) {
	t.Helper()
	var raw struct {
		ClientSecret string
		RefreshToken string
	}
	err := d.gormdb.Raw("SELECT gdrive_client_secret AS client_secret, gdrive_refresh_token AS refresh_token FROM settings WHERE id = 1").Scan(&raw).Error
	if err != nil {
		t.Fatalf("leer la fila cruda: %v", err)
	}
	return raw.ClientSecret, raw.RefreshToken
}

func TestSettingsSecretsStoredEncryptedAndReadBack(t *testing.T) {
	d := openSecretTestDB(t, secretTestKeyB64("k"))
	current, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	next := *current
	next.GoogleDrive.ClientSecret = "GOCSPX-prueba"
	next.GoogleDrive.RefreshToken = "1//refresh-prueba"
	if _, err := d.UpsertSettings(&next); err != nil {
		t.Fatal(err)
	}

	cs, rt := rawDriveSecrets(t, d)
	if !strings.HasPrefix(cs, "enc:v1:") || strings.Contains(cs, "GOCSPX") {
		t.Fatalf("client_secret debe guardarse cifrado, quedó %q", cs)
	}
	if !strings.HasPrefix(rt, "enc:v1:") || strings.Contains(rt, "refresh-prueba") {
		t.Fatalf("refresh_token debe guardarse cifrado, quedó %q", rt)
	}
	// El caller conserva el texto claro: el cifrado se hace sobre una copia.
	if next.GoogleDrive.ClientSecret != "GOCSPX-prueba" || next.GoogleDrive.RefreshToken != "1//refresh-prueba" {
		t.Fatalf("el objeto del caller no debe quedar cifrado: %+v", next.GoogleDrive)
	}

	// Sin caché, leer la fila devuelve el texto claro.
	d.currSettings.Store(nil)
	got, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	if got.GoogleDrive.ClientSecret != "GOCSPX-prueba" || got.GoogleDrive.RefreshToken != "1//refresh-prueba" {
		t.Fatalf("lectura desde la base: %+v", got.GoogleDrive)
	}
}

func TestSettingsLegacyPlaintextSecretsReadAndReencryptedOnSave(t *testing.T) {
	d := openSecretTestDB(t, secretTestKeyB64("k"))
	if _, err := d.GetStoredSettings(); err != nil { // crea la fila
		t.Fatal(err)
	}
	// Simula una fila anterior a la clave: texto plano en la base.
	if err := d.gormdb.Exec("UPDATE settings SET gdrive_client_secret = ?, gdrive_refresh_token = ? WHERE id = 1", "GOCSPX-viejo", "1//viejo").Error; err != nil {
		t.Fatal(err)
	}
	d.currSettings.Store(nil)
	got, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	if got.GoogleDrive.ClientSecret != "GOCSPX-viejo" || got.GoogleDrive.RefreshToken != "1//viejo" {
		t.Fatalf("el texto plano anterior debe leerse tal cual: %+v", got.GoogleDrive)
	}
	// Al volver a guardar, la fila queda cifrada.
	next := *got
	if _, err := d.UpsertSettings(&next); err != nil {
		t.Fatal(err)
	}
	cs, _ := rawDriveSecrets(t, d)
	if !strings.HasPrefix(cs, "enc:v1:") {
		t.Fatalf("al guardar, el secreto anterior debe quedar cifrado: %q", cs)
	}
}

func TestSettingsSecretsUnreadableWithOtherKeyDegradeToEmpty(t *testing.T) {
	d := openSecretTestDB(t, secretTestKeyB64("k"))
	current, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	next := *current
	next.GoogleDrive.ClientSecret = "GOCSPX-prueba"
	if _, err := d.UpsertSettings(&next); err != nil {
		t.Fatal(err)
	}

	// Cambia la clave: lo guardado ya no descifra. La lectura sigue y el secreto queda vacío.
	otherKey, err := models.ParseSecretKey(secretTestKeyB64("z"))
	if err != nil {
		t.Fatal(err)
	}
	d.secretKey = otherKey
	d.currSettings.Store(nil)
	got, err := d.GetStoredSettings()
	if err != nil {
		t.Fatalf("una clave equivocada no debe tumbar la lectura de ajustes: %v", err)
	}
	if got.GoogleDrive.ClientSecret != "" {
		t.Fatalf("un secreto que no descifra debe quedar vacío, quedó %q", got.GoogleDrive.ClientSecret)
	}
}

func TestSettingsUnreadableSecretsSurviveUnrelatedSavesAndRecoverOnKeyRestore(t *testing.T) {
	origKeyRaw := secretTestKeyB64("k")
	origKey, err := models.ParseSecretKey(origKeyRaw)
	if err != nil {
		t.Fatal(err)
	}
	otherKey, err := models.ParseSecretKey(secretTestKeyB64("z"))
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name      string
		brokenKey []byte
	}{
		{"clave equivocada", otherKey},
		{"clave eliminada en local", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := openSecretTestDB(t, origKeyRaw)
			current, err := d.GetStoredSettings()
			if err != nil {
				t.Fatal(err)
			}
			setup := *current
			setup.GoogleDrive.Enabled = true
			setup.GoogleDrive.ClientID = "cliente-1.apps.googleusercontent.com"
			setup.GoogleDrive.ClientSecret = "GOCSPX-secreto-original"
			setup.GoogleDrive.RefreshToken = "1//token-original"
			if _, err := d.UpsertSettings(&setup); err != nil {
				t.Fatal(err)
			}
			origCS, origRT := rawDriveSecrets(t, d)

			// Simula reinicio sin clave o con clave distinta.
			d.secretKey = tc.brokenKey
			d.currSettings.Store(nil)
			degraded, err := d.GetStoredSettings()
			if err != nil {
				t.Fatalf("GetStoredSettings con %s: %v", tc.name, err)
			}
			if degraded.GoogleDrive.ClientSecret != "" || degraded.GoogleDrive.RefreshToken != "" {
				t.Fatalf("en memoria deben degradar a vacío: %+v", degraded.GoogleDrive)
			}

			// Guardar otros ajustes (biblioteca y opciones no secretas de Drive) varias veces.
			edit1 := *degraded
			edit1.Library.MarathonMode = true
			edit1.GoogleDrive.ScanIntervalMinutes = 45
			saved1, err := d.UpsertSettings(&edit1)
			if err != nil {
				t.Fatalf("primer guardado con %s: %v", tc.name, err)
			}
			edit2 := *saved1
			edit2.Library.TmdbLanguage = "es-MX"
			if _, err := d.UpsertSettings(&edit2); err != nil {
				t.Fatalf("segundo guardado con %s: %v", tc.name, err)
			}

			afterCS, afterRT := rawDriveSecrets(t, d)
			if afterCS != origCS || afterRT != origRT {
				t.Fatalf("el texto cifrado original se pisó: antes=(%q,%q) después=(%q,%q)", origCS, origRT, afterCS, afterRT)
			}

			// Restaurar la clave original recupera ambos secretos intactos.
			d.secretKey = origKey
			d.currSettings.Store(nil)
			recovered, err := d.GetStoredSettings()
			if err != nil {
				t.Fatalf("GetStoredSettings tras restaurar clave: %v", err)
			}
			if !recovered.Library.MarathonMode || recovered.Library.TmdbLanguage != "es-MX" || recovered.GoogleDrive.ScanIntervalMinutes != 45 {
				t.Fatalf("los ajustes editados deben conservarse: lib=%+v drive=%+v", recovered.Library, recovered.GoogleDrive)
			}
			if recovered.GoogleDrive.ClientSecret != "GOCSPX-secreto-original" || recovered.GoogleDrive.RefreshToken != "1//token-original" {
				t.Fatalf("los secretos deben recuperarse al restaurar la clave: %+v", recovered.GoogleDrive)
			}
		})
	}
}

func TestSettingsUnreadableSecretsAllowExplicitDisconnectAndReplacement(t *testing.T) {
	origKeyRaw := secretTestKeyB64("k")
	origKey, _ := models.ParseSecretKey(origKeyRaw)
	otherKey, _ := models.ParseSecretKey(secretTestKeyB64("z"))

	d := openSecretTestDB(t, origKeyRaw)
	current, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	setup := *current
	setup.GoogleDrive.Enabled = true
	setup.GoogleDrive.ClientID = "cliente-1.apps.googleusercontent.com"
	setup.GoogleDrive.ClientSecret = "GOCSPX-secreto-original"
	setup.GoogleDrive.RefreshToken = "1//token-original"
	if _, err := d.UpsertSettings(&setup); err != nil {
		t.Fatal(err)
	}

	// Clave equivocada + desconexión explícita: borra refresh_token pero preserva client_secret.
	d.secretKey = otherKey
	d.currSettings.Store(nil)
	degraded, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	disconnect := *degraded
	disconnect.GoogleDrive.Enabled = false
	disconnect.GoogleDrive.RefreshToken = ""
	d.ClearUnreadableDriveRefreshToken()
	if _, err := d.UpsertSettings(&disconnect); err != nil {
		t.Fatal(err)
	}

	_, rtAfterDisconnect := rawDriveSecrets(t, d)
	if rtAfterDisconnect != "" {
		t.Fatalf("desconectar Drive debe vaciar refresh_token, quedó %q", rtAfterDisconnect)
	}

	// Si antes de cambiar credenciales se restaura la clave original, client_secret sigue ahí.
	d.secretKey = origKey
	d.currSettings.Store(nil)
	afterRestore, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	if afterRestore.GoogleDrive.ClientSecret != "GOCSPX-secreto-original" || afterRestore.GoogleDrive.RefreshToken != "" {
		t.Fatalf("tras desconectar debe conservar client_secret y vaciar refresh_token: %+v", afterRestore.GoogleDrive)
	}

	// Y con clave nueva, escribir un client_secret nuevo lo cifra con la clave nueva.
	d.secretKey = otherKey
	d.currSettings.Store(nil)
	degraded2, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	replace := *degraded2
	replace.GoogleDrive.ClientSecret = "GOCSPX-secreto-nuevo"
	if _, err := d.UpsertSettings(&replace); err != nil {
		t.Fatal(err)
	}
	d.currSettings.Store(nil)
	gotNew, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	if gotNew.GoogleDrive.ClientSecret != "GOCSPX-secreto-nuevo" {
		t.Fatalf("el nuevo secreto debe abrirse con la clave nueva: %+v", gotNew.GoogleDrive)
	}
}

func TestSettingsWithoutKeyStayPlaintext(t *testing.T) {
	d := openSecretTestDB(t, "")
	current, err := d.GetStoredSettings()
	if err != nil {
		t.Fatal(err)
	}
	next := *current
	next.GoogleDrive.ClientSecret = "GOCSPX-local"
	if _, err := d.UpsertSettings(&next); err != nil {
		t.Fatal(err)
	}
	cs, _ := rawDriveSecrets(t, d)
	if cs != "GOCSPX-local" {
		t.Fatalf("sin KAMEHOUSE_SECRET_KEY el secreto se guarda como antes, quedó %q", cs)
	}
}
