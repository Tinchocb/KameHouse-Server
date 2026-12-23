package models

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"
)

func testSecretKey(fill byte) []byte {
	return bytes.Repeat([]byte{fill}, 32)
}

func TestSecretRoundTrip(t *testing.T) {
	key := testSecretKey(1)
	sealed, err := SealSecret(key, "GOCSPX-abc")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(sealed, encryptedSecretPrefix) || strings.Contains(sealed, "GOCSPX") {
		t.Fatalf("el valor cifrado debe ocultar el secreto: %q", sealed)
	}
	plain, err := OpenSecret(key, sealed)
	if err != nil || plain != "GOCSPX-abc" {
		t.Fatalf("round trip: %q, %v", plain, err)
	}
}

func TestSecretSealIsRandomized(t *testing.T) {
	key := testSecretKey(2)
	a, err := SealSecret(key, "mismo")
	if err != nil {
		t.Fatal(err)
	}
	b, err := SealSecret(key, "mismo")
	if err != nil {
		t.Fatal(err)
	}
	if a == b {
		t.Fatal("dos cifrados del mismo valor no deben coincidir (nonce aleatorio)")
	}
}

func TestSecretEmptyStaysEmpty(t *testing.T) {
	key := testSecretKey(3)
	sealed, err := SealSecret(key, "")
	if err != nil || sealed != "" {
		t.Fatalf("un valor vacío debe seguir vacío: %q, %v", sealed, err)
	}
	plain, err := OpenSecret(key, "")
	if err != nil || plain != "" {
		t.Fatalf("abrir un valor vacío: %q, %v", plain, err)
	}
}

func TestSecretLegacyPlaintextIsReadAsIs(t *testing.T) {
	plain, err := OpenSecret(testSecretKey(4), "texto-plano-anterior")
	if err != nil || plain != "texto-plano-anterior" {
		t.Fatalf("texto plano anterior con clave: %q, %v", plain, err)
	}
	plain, err = OpenSecret(nil, "texto-plano-anterior")
	if err != nil || plain != "texto-plano-anterior" {
		t.Fatalf("texto plano anterior sin clave: %q, %v", plain, err)
	}
}

func TestSecretWrongOrMissingKeyFails(t *testing.T) {
	sealed, err := SealSecret(testSecretKey(5), "secreto")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenSecret(testSecretKey(6), sealed); err == nil {
		t.Fatal("con otra clave debe fallar")
	}
	if _, err := OpenSecret(nil, sealed); err == nil {
		t.Fatal("sin clave debe fallar")
	}
}

func TestSecretMalformedFails(t *testing.T) {
	if _, err := OpenSecret(testSecretKey(7), encryptedSecretPrefix+"no-es-base64!!"); err == nil {
		t.Fatal("base64 inválido debe fallar")
	}
	if _, err := OpenSecret(testSecretKey(7), encryptedSecretPrefix+base64.StdEncoding.EncodeToString([]byte("corto"))); err == nil {
		t.Fatal("un cifrado truncado debe fallar")
	}
}

func TestParseSecretKey(t *testing.T) {
	valid := base64.StdEncoding.EncodeToString(testSecretKey(8))
	if key, err := ParseSecretKey(" " + valid + "\n"); err != nil || len(key) != 32 {
		t.Fatalf("clave válida: %d bytes, %v", len(key), err)
	}
	for _, bad := range []string{"", "no-base64!!", base64.StdEncoding.EncodeToString([]byte("solo-16-bytes!!"))} {
		if _, err := ParseSecretKey(bad); err == nil {
			t.Fatalf("debe rechazar %q", bad)
		}
	}
}
