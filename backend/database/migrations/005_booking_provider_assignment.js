
const migration = {
    version: 5,
    name: "booking_provider_assignment",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Link a booking to its assigned provider (nullable - existing
            // bookings have no provider until assignment happens).
            await db.exec(`
                ALTER TABLE bookings
                ADD COLUMN provider_id INTEGER REFERENCES users(user_id)
            `);

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_bookings_provider_id
                ON bookings(provider_id);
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
