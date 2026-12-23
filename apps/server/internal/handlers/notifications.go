package handlers

import (
	"kamehouse/internal/database/models"

	"github.com/labstack/echo/v4"
)

// NotificationList is the payload returned by the notifications endpoint.
type NotificationList struct {
	Notifications []*models.Notification `json:"notifications"`
	UnreadCount   int64                  `json:"unreadCount"`
}

// HandleGetNotifications returns the most recent notifications with the unread count.
//
//	@summary returns recent notifications.
//	@desc Returns the latest in-app notifications (newest first) and the unread count.
//	@route /api/v1/notifications [GET]
//	@returns handlers.NotificationList
func (h *Handler) HandleGetNotifications(c echo.Context) error {
	notifications, err := h.App.Database.GetNotifications(50)
	if err != nil {
		return h.RespondWithError(c, err)
	}
	unread, err := h.App.Database.CountUnreadNotifications()
	if err != nil {
		return h.RespondWithError(c, err)
	}
	return h.RespondWithData(c, NotificationList{
		Notifications: notifications,
		UnreadCount:   unread,
	})
}
