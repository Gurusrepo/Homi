
const migration = {
    version: 2,
    name: "users_integrity_constraints",

    up: async (db) => {
        let transactionStarted = false;

        // Foreign key enforcement must be disabled
        // before starting the transaction.
        await db.exec("PRAGMA foreign_keys = OFF;");

        try {
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Create the replacement users table.
            await db.exec(`
                CREATE TABLE users_new (
                    user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name VARCHAR NOT NULL,
                    user_name VARCHAR NOT NULL UNIQUE,
                    password VARCHAR NOT NULL,
                    email VARCHAR NOT NULL UNIQUE,
                    phone VARCHAR NOT NULL
                        CHECK (
                            length(phone) = 10
                            AND phone NOT GLOB '*[^0-9]*'
                        )
                );
            `);

            // Preserve all existing user records and IDs.
            await db.run(`
                INSERT INTO users_new (
                    user_id,
                    name,
                    user_name,
                    password,
                    email,
                    phone
                )
                SELECT
                    user_id,
                    name,
                    user_name,
                    password,
                    email,
                    phone
                FROM users;
            `);

            // Replace the old table.
            await db.exec(`
                DROP TABLE users;
                ALTER TABLE users_new RENAME TO users;
            `);

            // Verify that dependent tables still have valid references.
            const violations = await db.all(`
                PRAGMA foreign_key_check;
            `);

            if (violations.length > 0) {
                throw new Error(
                    "Foreign key violations detected during users migration."
                );
            }

            await db.exec("COMMIT;");
            transactionStarted = false;

        } catch (error) {
            if (transactionStarted) {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            }

            throw error;

        } finally {
            // Restore foreign key enforcement.
            await db.exec("PRAGMA foreign_keys = ON;");
        }
    }
};

module.exports = migration;
