
const migration = {
    version: 10,
    name: "booking_estimate_rejection_reason",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Store the customer's rejection reason when an estimate version is
            // rejected. Preserved permanently - never silently discarded.
            await db.exec(`
                ALTER TABLE booking_estimates
                ADD COLUMN rejection_reason TEXT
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
