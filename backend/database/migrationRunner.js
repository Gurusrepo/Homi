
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
            require("./migrations/003_customer_cancellations"),
            require("./migrations/004_provider_roles"),
            require("./migrations/005_booking_provider_assignment"),
            require("./migrations/006_booking_inspections"),
            require("./migrations/007_booking_estimates"),
            require("./migrations/008_booking_status_history"),
            require("./migrations/009_booking_assignment_history"),
            require("./migrations/010_booking_estimate_rejection_reason"),
            require("./migrations/011_provider_confirmed_booking_status"),
            require("./migrations/012_customer_notifications"),
            require("./migrations/013_booking_reviews")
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
