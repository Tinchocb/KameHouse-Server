package handlers

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"kamehouse/internal/core"

	"github.com/labstack/echo/v4"
	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"
)

// Cuando el reproductor salta a otro punto o se cierra, la lectura en Drive se cancela. En una
// semana de logs eso salió 7 veces como "Failed to stream media from Drive: context canceled".
func TestDriveStreamFailureClassification(t *testing.T) {
	var logs bytes.Buffer
	logger := zerolog.New(&logs).Level(zerolog.InfoLevel)
	h := &Handler{App: &core.App{CoreServices: core.CoreServices{Logger: &logger}}}
	e := echo.New()
	newContext := func(ctx context.Context) (echo.Context, *httptest.ResponseRecorder) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/drive/play?fileId=abc", nil).WithContext(ctx)
		rec := httptest.NewRecorder()
		return e.NewContext(req, rec), rec
	}

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	c, rec := newContext(canceled)
	require.NoError(t, h.driveStreamFailure(c, context.Canceled, "abc"))
	require.Zero(t, rec.Body.Len(), "no se responde a un cliente que ya se fue")
	require.Empty(t, logs.String(), "una cancelación no queda como error")

	c, rec = newContext(context.Background())
	require.NoError(t, h.driveStreamFailure(c, errors.New("drive api request failed: 500"), "abc"))
	require.Equal(t, http.StatusBadGateway, rec.Code)
	require.Contains(t, logs.String(), "Failed to stream media from Drive")
	require.Contains(t, logs.String(), "abc")
}
