const migration = {
    version: 12,
    name: "customer_notifications",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            await db.exec(`
                CREATE TABLE customer_notifications (
                    notification_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_id INTEGER NOT NULL,
                    type TEXT NOT NULL
                        CHECK (type IN (
                            'BOOKING_CREATED',
                            'PARTNER_ASSIGNED',
                            'PARTNER_CONFIRMED',
                            'PARTNER_REJECTED',
                            'INSPECTION_COMPLETED',
                            'ESTIMATE_SUBMITTED',
                            'ESTIMATE_REVISED',
                            'SERVICE_STARTED',
                            'SERVICE_COMPLETED',
                            'BOOKING_CANCELLED',
                            'BOOKING_RESCHEDULED'
                        )),
                    title TEXT NOT NULL,
                    message TEXT NOT NULL,
                    booking_id INTEGER,
                    event_key TEXT NOT NULL UNIQUE,
                    is_read INTEGER NOT NULL DEFAULT 0
                        CHECK (is_read IN (0, 1)),
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    read_at DATETIME,
                    FOREIGN KEY (customer_id)
                        REFERENCES users(user_id)
                        ON DELETE CASCADE,
                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE SET NULL
                );

                CREATE INDEX idx_customer_notifications_customer_created
                ON customer_notifications(
                    customer_id, created_at DESC, notification_id DESC
                );

                CREATE INDEX idx_customer_notifications_unread
                ON customer_notifications(
                    customer_id, is_read, created_at DESC, notification_id DESC
                );

                CREATE INDEX idx_customer_notifications_booking
                ON customer_notifications(booking_id);

                CREATE TABLE booking_reschedule_history (
                    reschedule_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    booking_id INTEGER NOT NULL,
                    previous_date TEXT NOT NULL,
                    previous_time TEXT NOT NULL,
                    new_date TEXT NOT NULL,
                    new_time TEXT NOT NULL,
                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE CASCADE
                );

                CREATE INDEX idx_booking_reschedule_history_booking
                ON booking_reschedule_history(booking_id);
            `);

            await db.exec("COMMIT;");
            transactionStarted = false;
        } catch (error) {
            if (transactionStarted) {
                try {
                    await db.exec("ROLLBACK;");
                    transactionStarted = false;
                } catch (rollbackError) {
                    console.error(
                        "Customer notification migration rollback failed:",
                        rollbackError,
                        "Original error:",
                        error
                    );
                }
            }

            throw error;
        }
    }
};

module.exports = migration;
