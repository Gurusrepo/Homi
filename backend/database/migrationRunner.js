
const runMigrations = async (db) => {
    try {
        // Create migration tracking table
        await db.exec(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                migration_name TEXT NOT NULL,
                applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // List migrations in execution order
        const migrations = [
            require("./migrations/001_address_integrity"),
            require("./migrations/002_users_integrity"),
            require("./migrations/003_customer_cancellations")
        ];

        for (const migration of migrations) {

            const existingMigration = await db.get(
                `SELECT version FROM schema_migrations
                 WHERE version = ?`,
                [migration.version]
            );

            // Skip migrations that already ran
            if (existingMigration) {
                continue;
            }

            // Execute migration
            await migration.up(db);

            // Record successful migration
            await db.run(
                `INSERT INTO schema_migrations
                 (version, migration_name)
                 VALUES (?, ?)`,
                [migration.version, migration.name]
            );
        }

    } catch (error) {
        console.error("Database migration failed:", error.message);
        throw error;
    }
};

module.exports = runMigrations;
