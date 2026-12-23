package handlers

import (
	"fmt"

	"github.com/labstack/echo/v4"
)

// driveRedirectURI decide la URI de redirección del OAuth de Drive.
//
// En modo nube es siempre KAMEHOUSE_PUBLIC_URL + /api/v1/drive/callback: no depende de la
// cabecera Host ni de X-Forwarded-Proto. Fuera de la nube se respeta la URI pedida y, si no
// hay ninguna, se deduce de la petición.
func (h *Handler) driveRedirectURI(c echo.Context, requested string) string {
	if h.App != nil && h.App.Cloud.Enabled && h.App.Cloud.PublicURL != "" {
		return h.App.Cloud.PublicURL + "/api/v1/drive/callback"
	}
	if requested != "" {
		return requested
	}
	proto := "http"
	if c.IsTLS() || c.Request().Header.Get("X-Forwarded-Proto") == "https" {
		proto = "https"
	}
	return fmt.Sprintf("%s://%s/api/v1/drive/callback", proto, c.Request().Host)
}
