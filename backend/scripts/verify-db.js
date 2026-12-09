// Read-only verification of the existing Homi SQLite database.
//
// Uses the same `sqlite3` driver as the application, opened with OPEN_READONLY,
// so it cannot write to the database even by accident. Prisma is not used here:
// `prisma db execute` only proves CLI connectivity and does not return rows.
//
// Usage: node scripts/verify-db.js
// Exit code 0 = all checks passed, 1 = at least one check failed.

const path = require("path");
const fs = require("fs");
const sqlite3 = require("sqlite3");

const dbPath = path.resolve(__dirname, "..", "database", "database.db");

const EXPECTED_MINIMUMS = {
    service_categories: 8,
    services: 36,
    users: 1,
    addresses: 1,
    bookings: 2,
    customer_booking_cancellations: 1,
};

const EXPECTED_MIGRATIONS = [1, 2, 3];

const openReadOnly = () =>
    new Promise((resolve, reject) => {
        const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, (err) =>
            err ? reject(err) : resolve(db)
        );
    });

const all = (db, sql, params = []) =>
    new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
    });

const close = (db) => new Promise((resolve) => db.close(() => resolve()));

const main = async () => {
    const failures = [];

    const fail = (message) => {
        failures.push(message);
        console.error(`  FAIL  ${message}`);
    };

    const pass = (message) => console.log(`  ok    ${message}`);

    if (!fs.existsSync(dbPath)) {
        console.error(`Database not found: ${dbPath}`);
        return 1;
    }

    const expectedPath = path.join("backend", "database", "database.db");
    if (!dbPath.toLowerCase().endsWith(expectedPath.toLowerCase())) {
        fail(`Resolved database path is not the expected file: ${dbPath}`);
    } else {
        pass(`database path: ${dbPath}`);
    }

    const db = await openReadOnly();

    try {
        const integrity = await all(db, "PRAGMA integrity_check");
        const integrityValue = integrity[0] && integrity[0].integrity_check;

        if (integrityValue === "ok") {
            pass("PRAGMA integrity_check = ok");
        } else {
            fail(`PRAGMA integrity_check = ${JSON.stringify(integrity)}`);
        }

        const foreignKeyViolations = await all(db, "PRAGMA foreign_key_check");
        if (foreignKeyViolations.length === 0) {
            pass("PRAGMA foreign_key_check = no violations");
        } else {
            fail(
                `PRAGMA foreign_key_check found ${foreignKeyViolations.length} violation(s)`
            );
        }

        const tables = await all(
            db,
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
        );
        const tableNames = tables.map((row) => row.name);

        const counts = {};
        for (const table of tableNames) {
            const rows = await all(db, `SELECT COUNT(*) AS n FROM "${table}"`);
            counts[table] = rows[0].n;
        }

        console.log(`  tables: ${tableNames.join(", ")}`);
        console.log(`  counts: ${JSON.stringify(counts)}`);

        for (const [table, minimum] of Object.entries(EXPECTED_MINIMUMS)) {
            if (!(table in counts)) {
                fail(`missing table: ${table}`);
            } else if (counts[table] < minimum) {
                fail(`${table} = ${counts[table]}, expected at least ${minimum}`);
            } else {
                pass(`${table} = ${counts[table]} (>= ${minimum})`);
            }
        }

        const migrations = await all(
            db,
            "SELECT version FROM schema_migrations ORDER BY version"
        );
        const versions = migrations.map((row) => row.version);

        for (const version of EXPECTED_MIGRATIONS) {
            if (!versions.includes(version)) {
                fail(`migration ${version} is not recorded in schema_migrations`);
            }
        }

        if (EXPECTED_MIGRATIONS.every((version) => versions.includes(version))) {
            pass(`schema_migrations = [${versions.join(", ")}]`);
        }
    } finally {
        await close(db);
    }

    if (failures.length > 0) {
        console.error(`\n${failures.length} check(s) failed.`);
        return 1;
    }

    console.log("\nAll read-only database checks passed.");
    return 0;
};

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error("Verification error:", error.message);
        process.exit(1);
    });
