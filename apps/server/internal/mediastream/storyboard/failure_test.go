package storyboard

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"kamehouse/internal/util/resourcebudget"
)

// fakeFFmpegEnv hace que el binario de tests se comporte como un ffmpeg de prueba: se ejercita
// el proceso real (stderr, cancelación) sin depender de que ffmpeg esté instalado.
const fakeFFmpegEnv = "STORYBOARD_FAKE_FFMPEG"

func TestMain(m *testing.M) {
	switch os.Getenv(fakeFFmpegEnv) {
	case "hang": // como ffmpeg esperando a Drive
		time.Sleep(time.Minute)
		os.Exit(1)
	case "fail":
		fmt.Fprintln(os.Stderr, "input: Invalid data found when processing input")
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func useFreshBudget(t *testing.T) {
	t.Helper()
	previous := resourcebudget.Shared
	resourcebudget.Shared = resourcebudget.NewCoordinator(0, nil)
	t.Cleanup(func() { resourcebudget.Shared = previous })
}

// El reproductor web cancela el pedido al pasar a otro punto de la barra. Antes salía como
// "preview frame extraction failed" y no se distinguía de una falla real.
func TestEnsureFrameReportsCancellation(t *testing.T) {
	useFreshBudget(t)
	t.Setenv(fakeFFmpegEnv, "hang")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	time.AfterFunc(200*time.Millisecond, cancel)
	start := time.Now()
	_, err := EnsureFrame(ctx, t.TempDir(), Key("x", 0, 0), "input", os.Args[0], 0)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("want context.Canceled, got %v", err)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatal("ffmpeg was not stopped on cancellation")
	}
}

// Una falla real conserva lo que dijo ffmpeg, para que el log tenga la causa.
func TestExtractionErrorsKeepFFmpegOutput(t *testing.T) {
	useFreshBudget(t)
	t.Setenv(fakeFFmpegEnv, "fail")
	_, frameErr := EnsureFrame(context.Background(), t.TempDir(), Key("x", 0, 0), "input", os.Args[0], 0)
	_, sheetErr := Ensure(context.Background(), t.TempDir(), Key("y", 0, 0), "input", os.Args[0], 0)
	for name, err := range map[string]error{"frame": frameErr, "sheet": sheetErr} {
		if err == nil || !strings.Contains(err.Error(), "Invalid data found") {
			t.Fatalf("%s: want ffmpeg output in error, got %v", name, err)
		}
	}
}

// Lo que pasa del límite se descarta sin cortar la escritura (si no, ffmpeg podría trabarse).
func TestBoundedBufferNeverShortWrites(t *testing.T) {
	b := &boundedBuffer{max: 4}
	if n, err := b.Write([]byte("abcdef")); n != 6 || err != nil {
		t.Fatalf("short write: %d %v", n, err)
	}
	if n, _ := b.Write([]byte("gh")); n != 2 || b.buf.String() != "abcd" {
		t.Fatalf("got %d %q", n, b.buf.String())
	}
}
