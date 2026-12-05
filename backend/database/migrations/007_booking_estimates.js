
const migration = {
    version: 7,
    name: "booking_estimates",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Multiple immutable estimate versions per booking. Only one
            // PENDING version exists at a time; newer versions SUPERSEDE
            // prior PENDING versions (correction #1).
            await db.exec(`
                CREATE TABLE IF NOT EXISTS booking_estimates (
                    estimate_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    booking_id INTEGER NOT NULL,
                    provider_id INTEGER NOT NULL,
                    version INTEGER NOT NULL,
                    estimated_price REAL NOT NULL
                        CHECK (estimated_price >= 0),
                    final_price_proposed REAL
                        CHECK (final_price_proposed >= 0),
                    estimate_details TEXT,
                    status TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN (
                            'PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED'
                        )),
                    submitted_at DATETIME,
                    responded_at DATETIME,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE CASCADE,
                    FOREIGN KEY (provider_id)
                        REFERENCES users(user_id)
                        ON DELETE CASCADE,
                    UNIQUE (booking_id, version)
                );
            `);

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_booking_estimates_booking
                ON booking_estimates(booking_id);
            `);

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_booking_estimates_status
                ON booking_estimates(status);
            `);

            await db.exec("COMMIT;");
            transactionStarted = false;

        } catch (error) {

            if (transactionStarted) {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            }

            throw error;

        } finally {
            await db.exec("PRAGMA foreign_keys = ON;");
        }
    }
};

module.exports = migration;
