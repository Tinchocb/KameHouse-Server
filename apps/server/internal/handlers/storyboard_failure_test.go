package handlers

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"kamehouse/internal/core"
	"kamehouse/internal/mediastream/storyboard"

	"github.com/labstack/echo/v4"
	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"
)

// El reproductor web cancela el pedido de un fotograma al pasar a otro punto de la barra. En
// una semana de logs hubo 84 «No se pudo preparar la vista previa» (502), sin causa registrada.
func TestStoryboardFailureClassification(t *testing.T) {
	var logs bytes.Buffer
	logger := zerolog.New(&logs)
	h := &Handler{App: &core.App{CoreServices: core.CoreServices{Logger: &logger}}}
	e := echo.New()
	newContext := func(ctx context.Context) (echo.Context, *httptest.ResponseRecorder) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/video-storyboard?sheet=3&frame=5", nil).WithContext(ctx)
		rec := httptest.NewRecorder()
		return e.NewContext(req, rec), rec
	}
	const path = "gdrive://id/ep.mkv"

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	c, _ := newContext(canceled)
	require.NoError(t, h.storyboardFailure(c, context.Canceled, path), "una cancelación no es una falla")
	require.Empty(t, logs.String())

	c, rec := newContext(context.Background())
	err := h.storyboardFailure(c, storyboard.ErrBusy, path)
	require.Equal(t, http.StatusServiceUnavailable, err.(*echo.HTTPError).Code)
	require.Equal(t, "3", rec.Header().Get("Retry-After"))
	require.Empty(t, logs.String(), "ocupado tampoco es una falla")

	c, _ = newContext(context.Background())
	err = h.storyboardFailure(c, errors.New("preview frame extraction failed: exit status 1: Invalid data found"), path)
	require.Equal(t, http.StatusBadGateway, err.(*echo.HTTPError).Code)
	require.Contains(t, logs.String(), "Invalid data found", "la causa queda en el log")
	require.Contains(t, logs.String(), path)
}
