const MIGRATIONS = [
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
    require("./migrations/013_booking_reviews"),
    require("./migrations/014_email_change_verification"),
    require("./migrations/015_auth_token_version"),
    require("./migrations/016_rate_limit_counters"),
    require("./migrations/017_registration_email_verification")
];

const createSchemaMigrationsTable = async (db) => {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            migration_name TEXT NOT NULL,
            applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);
};

// Run a set of migrations against an already-open connection.
//
// Migrations that set `runnerManaged: true` leave transaction control to this
// runner so their DDL and the schema_migrations version row commit together.
// Legacy migrations keep their own BEGIN/COMMIT blocks unchanged.
const runMigrationSet = async (db, migrations) => {
    await createSchemaMigrationsTable(db);

    for (const migration of migrations) {
        const existingMigration = await db.get(
            `SELECT version FROM schema_migrations
             WHERE version = ?`,
            [migration.version]
        );

        if (existingMigration) {
            continue;
        }

        if (migration.runnerManaged) {
            let transactionStarted = false;

            try {
                await db.exec("BEGIN IMMEDIATE;");
                transactionStarted = true;

                await migration.up(db);

                await db.run(
                    `INSERT INTO schema_migrations
                     (version, migration_name)
                     VALUES (?, ?)`,
                    [migration.version, migration.name]
                );

                await db.exec("COMMIT;");
                transactionStarted = false;
            } catch (error) {
                if (transactionStarted) {
                    try {
                        await db.exec("ROLLBACK;");
                        transactionStarted = false;
                    } catch (rollbackError) {
                        console.error(
                            "Migration rollback failed:",
                            rollbackError,
                            "Original error:",
                            error
                        );
                    }
                }

                throw error;
            }

            continue;
        }

        await migration.up(db);

        await db.run(
            `INSERT INTO schema_migrations
             (version, migration_name)
             VALUES (?, ?)`,
            [migration.version, migration.name]
        );
    }
};

const runMigrations = async (db) => {
    try {
        await runMigrationSet(db, MIGRATIONS);
    } catch (error) {
        console.error("Database migration failed:", error.message);
        throw error;
    }
};

module.exports = runMigrations;
module.exports.runMigrationSet = runMigrationSet;
module.exports.migrations = MIGRATIONS;
