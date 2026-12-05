const migration = {
    version: 13,
    name: "booking_reviews",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            await db.exec(`
                CREATE TABLE booking_reviews (
                    review_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    booking_id INTEGER NOT NULL UNIQUE,
                    customer_id INTEGER NOT NULL,
                    rating INTEGER NOT NULL
                        CHECK (
                            typeof(rating) = 'integer'
                            AND rating BETWEEN 1 AND 5
                        ),
                    comment TEXT NOT NULL
                        CHECK (
                            length(trim(comment))
                            BETWEEN 1 AND 600
                        ),
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE CASCADE,

                    FOREIGN KEY (customer_id)
                        REFERENCES users(user_id)
                        ON DELETE CASCADE
                );

                CREATE INDEX idx_booking_reviews_customer_created
                ON booking_reviews(
                    customer_id, created_at DESC, review_id DESC
                );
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
                        "Booking reviews migration rollback failed:",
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
