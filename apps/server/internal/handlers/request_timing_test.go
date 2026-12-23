package handlers

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"
)

// Una petición lenta deja en el log cuánto tardó cada paso, con el trace_id del aviso
// "Slow request detected". Una rápida no escribe nada.
func TestRequestStepsLogOnlySlowRequests(t *testing.T) {
	var logs bytes.Buffer
	logger := zerolog.New(&logs)
	ctx := context.WithValue(context.Background(), TraceIDKey, "abc123")

	fast := newRequestSteps()
	fast.done("ffprobe")
	fast.logIfSlow(ctx, &logger, "lenta", "gdrive://id/ep.mkv")
	require.Empty(t, logs.String())

	slow := newRequestSteps()
	slow.start = slow.start.Add(-3 * time.Second) // como si hubiera empezado hace 3 s
	slow.done("drive_metadata")
	slow.took("subtitles_external", 1500*time.Millisecond)
	slow.logIfSlow(ctx, &logger, "lenta", "gdrive://id/ep.mkv")
	out := logs.String()
	for _, want := range []string{`"trace_id":"abc123"`, `"total":`, `"drive_metadata":`, `"subtitles_external":1500`, `"path":"gdrive://id/ep.mkv"`} {
		require.Contains(t, out, want)
	}
}

// Sin desglose (nil) las marcas no fallan: quien llama no tiene que comprobarlo.
func TestRequestStepsNilIsSafe(t *testing.T) {
	var s *requestSteps
	s.done("x")
	s.took("y", time.Second)
	s.logIfSlow(context.Background(), nil, "msg", "")
}
