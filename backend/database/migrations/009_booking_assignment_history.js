
const migration = {
    version: 9,
    name: "booking_assignment_history",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Records every provider assignment action (ASSIGNED, REASSIGNED,
            // REJECTED, UNASSIGNED, CONFIRMED) with reasons (correction #3).
            await db.exec(`
                CREATE TABLE IF NOT EXISTS booking_assignment_history (
                    assignment_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    booking_id INTEGER NOT NULL,
                    provider_id INTEGER,
                    action TEXT NOT NULL
                        CHECK (action IN (
                            'ASSIGNED', 'REASSIGNED', 'REJECTED',
                            'UNASSIGNED', 'CONFIRMED'
                        )),
                    reason TEXT,
                    performed_by INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (booking_id)
                        REFERENCES bookings(booking_id)
                        ON DELETE CASCADE,
                    FOREIGN KEY (provider_id)
                        REFERENCES users(user_id)
                        ON DELETE SET NULL,
                    FOREIGN KEY (performed_by)
                        REFERENCES users(user_id)
                        ON DELETE SET NULL
                );
            `);

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_booking_assignment_history_booking
                ON booking_assignment_history(booking_id);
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
