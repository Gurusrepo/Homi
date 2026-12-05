const express = require("express");
const route = express.Router();

const AuthenticateCustomer = require("../middleware/authCustomer");
const {
    getNotifications,
    getUnreadCount,
    markNotificationRead,
    markAllNotificationsRead
} = require("../controllers/notificationcontroller");

route.get("/", AuthenticateCustomer, getNotifications);
route.get("/unread-count", AuthenticateCustomer, getUnreadCount);
route.patch("/read-all", AuthenticateCustomer, markAllNotificationsRead);
route.patch("/:notificationId/read", AuthenticateCustomer, markNotificationRead);

module.exports = route;
