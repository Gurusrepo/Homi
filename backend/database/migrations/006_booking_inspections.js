
const migration = {
    version: 6,
    name: "booking_inspections",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Multiple inspection records per booking, versioned for history
            // preservation (correction #2).
            await db.exec(`
                CREATE TABLE IF NOT EXISTS booking_inspections (
                    inspection_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    booking_id INTEGER NOT NULL,
                    provider_id INTEGER NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    inspection_notes TEXT,
                    findings TEXT,
                    inspected_at DATETIME,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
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
                CREATE INDEX IF NOT EXISTS idx_booking_inspections_booking
                ON booking_inspections(booking_id);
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
