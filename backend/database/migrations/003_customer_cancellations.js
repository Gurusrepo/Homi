
const migration = {
    version: 3,
    name: "customer_cancellations",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            await db.exec(`
                CREATE TABLE customer_booking_cancellations (
                    cancellation_id INTEGER PRIMARY KEY AUTOINCREMENT,

                    booking_id INTEGER NOT NULL UNIQUE,
                    user_id INTEGER NOT NULL,

                    reason_code TEXT NOT NULL
                        CHECK (reason_code IN (
                            'CHANGE_OF_PLANS',
                            'SCHEDULE_CONFLICT',
                            'SERVICE_NO_LONGER_REQUIRED',
                            'BOOKED_BY_MISTAKE',
                            'PRICE_CONCERN',
                            'OTHER'
                        )),

                    reason_details TEXT NOT NULL
                        CHECK (
                            length(trim(reason_details))
                            BETWEEN 1 AND 600
                        ),

                    review_status TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK (review_status IN (
                            'PENDING',
                            'JUSTIFIED',
                            'UNJUSTIFIED'
                        )),

                    reviewed_at DATETIME,
                    review_notes TEXT,

                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,

                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE CASCADE,

                    FOREIGN KEY (user_id)
                        REFERENCES users(user_id)
                        ON DELETE CASCADE
                );
            `);

            await db.exec(`
                CREATE INDEX idx_customer_cancellations_user
                ON customer_booking_cancellations(user_id);
            `);

            await db.exec("COMMIT;");
            transactionStarted = false;

        } catch (error) {

            if (transactionStarted) {
                await db.exec("ROLLBACK;");
            }

            throw error;
        }
    }
};

module.exports = migration;
