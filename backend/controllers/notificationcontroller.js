const initializedb = require("../database/database");

const getNotifications = async (request, response) => {
    try {
        const customerId = request.user_id;
        const { page = "1", limit = "10", unread_only } = request.query;

        if (!/^[1-9]\d*$/.test(page) || !/^[1-9]\d*$/.test(limit)) {
            return response.status(400).json({
                error: "Page and limit must be positive integers"
            });
        }

        if (unread_only !== undefined && !["true", "false"].includes(unread_only)) {
            return response.status(400).json({
                error: "unread_only must be true or false"
            });
        }

        const currentPage = Number(page);
        const pageLimit = Number(limit);
        const offset = (currentPage - 1) * pageLimit;

        if (
            !Number.isSafeInteger(currentPage) ||
            !Number.isSafeInteger(pageLimit) ||
            pageLimit > 50 ||
            !Number.isSafeInteger(offset)
        ) {
            return response.status(400).json({
                error: "Invalid pagination values. Maximum limit is 50"
            });
        }

        const db = await initializedb();
        const conditions = unread_only === "true"
            ? "customer_id = ? AND is_read = 0"
            : "customer_id = ?";
        const parameters = [customerId];

        const total = await db.get(
            `SELECT COUNT(*) AS totalNotifications
             FROM customer_notifications
             WHERE ${conditions}`,
            parameters
        );
        const notifications = await db.all(
            `SELECT notification_id, type, title, message, booking_id,
                    is_read, created_at, read_at
             FROM customer_notifications
             WHERE ${conditions}
             ORDER BY created_at DESC, notification_id DESC
             LIMIT ? OFFSET ?`,
            [...parameters, pageLimit, offset]
        );

        return response.status(200).json({
            notifications,
            pagination: {
                currentPage,
                limit: pageLimit,
                totalNotifications: total.totalNotifications,
                totalPages: Math.ceil(total.totalNotifications / pageLimit)
            }
        });
    } catch (error) {
        console.error("Get notifications error:", error.message);
        return response.status(500).json({
            error: "Unable to fetch notifications"
        });
    }
};

const getUnreadCount = async (request, response) => {
    try {
        const db = await initializedb();
        const result = await db.get(
            `SELECT COUNT(*) AS unread_count
             FROM customer_notifications
             WHERE customer_id = ? AND is_read = 0`,
            [request.user_id]
        );

        return response.status(200).json({
            unread_count: result.unread_count
        });
    } catch (error) {
        console.error("Get unread notification count error:", error.message);
        return response.status(500).json({
            error: "Unable to fetch unread notification count"
        });
    }
};

const markNotificationRead = async (request, response) => {
    try {
        const notificationId = request.params.notificationId;

        if (!/^[1-9]\d*$/.test(notificationId)) {
            return response.status(400).json({
                error: "Invalid notification ID"
            });
        }

        const id = Number(notificationId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({
                error: "Invalid notification ID"
            });
        }

        const db = await initializedb();
        const result = await db.run(
            `UPDATE customer_notifications
             SET is_read = 1, read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
             WHERE notification_id = ? AND customer_id = ?`,
            [id, request.user_id]
        );

        if (result.changes !== 1) {
            return response.status(404).json({
                error: "Notification not found"
            });
        }

        const notification = await db.get(
            `SELECT notification_id, is_read, read_at
             FROM customer_notifications
             WHERE notification_id = ? AND customer_id = ?`,
            [id, request.user_id]
        );

        return response.status(200).json({ notification });
    } catch (error) {
        console.error("Mark notification read error:", error.message);
        return response.status(500).json({
            error: "Unable to mark notification as read"
        });
    }
};

const markAllNotificationsRead = async (request, response) => {
    try {
        const db = await initializedb();
        const result = await db.run(
            `UPDATE customer_notifications
             SET is_read = 1, read_at = CURRENT_TIMESTAMP
             WHERE customer_id = ? AND is_read = 0`,
            [request.user_id]
        );

        return response.status(200).json({
            updated_count: result.changes
        });
    } catch (error) {
        console.error("Mark all notifications read error:", error.message);
        return response.status(500).json({
            error: "Unable to mark notifications as read"
        });
    }
};

module.exports = {
    getNotifications,
    getUnreadCount,
    markNotificationRead,
    markAllNotificationsRead
};
