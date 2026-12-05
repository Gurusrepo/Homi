
const migration = {
    version: 8,
    name: "booking_status_history",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Audit trail of every booking status change.
            await db.exec(`
                CREATE TABLE IF NOT EXISTS booking_status_history (
                    history_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    booking_id INTEGER NOT NULL,
                    from_status TEXT,
                    to_status TEXT NOT NULL,
                    changed_by INTEGER,
                    changed_by_role TEXT,
                    changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    notes TEXT,
                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE CASCADE,
                    FOREIGN KEY (changed_by)
                        REFERENCES users(user_id)
                        ON DELETE SET NULL
                );
            `);

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_booking_status_history_booking
                ON booking_status_history(booking_id);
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
