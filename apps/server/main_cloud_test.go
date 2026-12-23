package main

import (
	"net"
	"testing"

	"github.com/rs/zerolog"
)

// En modo nube el proxy apunta a un puerto fijo: si está ocupado, el arranque debe fallar en
// lugar de caer a un puerto efímero que nadie conoce.
func TestResolveBindableAddressStrictPortFailsWhenBusy(t *testing.T) {
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	port := busy.Addr().(*net.TCPAddr).Port

	logger := zerolog.Nop()
	if l, _, _, err := resolveBindableAddress("127.0.0.1", port, true, &logger); err == nil {
		l.Close()
		t.Fatal("con puerto estricto y puerto ocupado el arranque debe fallar")
	}
}

// Fuera del modo estricto se mantiene el comportamiento de siempre: puerto efímero si hace falta.
func TestResolveBindableAddressFallsBackWhenNotStrict(t *testing.T) {
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	port := busy.Addr().(*net.TCPAddr).Port

	logger := zerolog.Nop()
	l, _, got, err := resolveBindableAddress("127.0.0.1", port, false, &logger)
	if err != nil {
		t.Fatalf("sin modo estricto debía caer a un puerto efímero: %v", err)
	}
	defer l.Close()
	if got == 0 || got == port {
		t.Fatalf("puerto de respaldo inesperado: %d (ocupado: %d)", got, port)
	}
}
