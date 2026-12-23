package models

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"strings"
)

// Los secretos de Google Drive (client_secret y refresh_token) se guardan cifrados con
// AES-256-GCM cuando el servidor tiene KAMEHOUSE_SECRET_KEY. Formato: "enc:v1:" seguido de
// base64(nonce || cifrado). Un valor sin prefijo es texto plano de una fila anterior a la
// clave: se lee tal cual y se cifra en el siguiente guardado.
const encryptedSecretPrefix = "enc:v1:"

// ParseSecretKey valida KAMEHOUSE_SECRET_KEY: 32 bytes codificados en base64 estándar.
func ParseSecretKey(raw string) ([]byte, error) {
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil || len(key) != 32 {
		return nil, errors.New("KAMEHOUSE_SECRET_KEY debe ser 32 bytes en base64 (genera una con: openssl rand -base64 32)")
	}
	return key, nil
}

// SealSecret cifra un secreto. Un valor vacío se devuelve vacío, sin prefijo.
func SealSecret(key []byte, plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	aead, err := newSecretAEAD(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := aead.Seal(nonce, nonce, []byte(plain), nil)
	return encryptedSecretPrefix + base64.StdEncoding.EncodeToString(sealed), nil
}

// OpenSecret descifra un valor guardado. Sin prefijo (texto plano anterior a la clave) lo
// devuelve tal cual. Con prefijo exige la clave que lo cifró: sin clave, o con otra, da error.
func OpenSecret(key []byte, stored string) (string, error) {
	if !strings.HasPrefix(stored, encryptedSecretPrefix) {
		return stored, nil
	}
	if len(key) == 0 {
		return "", errors.New("hay un secreto cifrado guardado pero KAMEHOUSE_SECRET_KEY no está configurada")
	}
	aead, err := newSecretAEAD(key)
	if err != nil {
		return "", err
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, encryptedSecretPrefix))
	if err != nil || len(raw) < aead.NonceSize() {
		return "", errors.New("secreto cifrado malformado")
	}
	plain, err := aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], nil)
	if err != nil {
		return "", errors.New("secreto cifrado no descifra: KAMEHOUSE_SECRET_KEY no es la que lo cifró")
	}
	return string(plain), nil
}

func newSecretAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, errors.New("clave de cifrado inválida: se esperan 32 bytes")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
