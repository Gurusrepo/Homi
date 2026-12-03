
const migration = {
    version: 4,
    name: "provider_roles",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            // Add role column to users (default CUSTOMER for existing users).
            await db.exec(`
                ALTER TABLE users
                ADD COLUMN role VARCHAR NOT NULL DEFAULT 'CUSTOMER'
            `);

            // Add active status column to users.
            await db.exec(`
                ALTER TABLE users
                ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1
                    CHECK (is_active IN (0, 1))
            `);

            // Index for role-based lookups (provider/admin assignment).
            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_users_role
                ON users(role);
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
