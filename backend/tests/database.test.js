const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REAL_DB_PATH = path.join(__dirname, "..", "database", "database.db");
const TEST_DB_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-db-test-${process.pid}-`)
);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "database.db");

process.env.DATABASE_PATH = TEST_DB_PATH;

const sha256 = (filePath) =>
    crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

const realDatabaseExists = fs.existsSync(REAL_DB_PATH);
const realDbHashBefore = realDatabaseExists ? sha256(REAL_DB_PATH) : null;

const initializedb = require("../database/database");
let primaryDb = null;
let reinitializedDb = null;

after(async () => {
    try {
        if (reinitializedDb) {
            await reinitializedDb.close();
        }
        if (primaryDb) {
            await primaryDb.close();
        }
    } finally {
        fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
    }
});

test("initializes the configured temporary database", async () => {
    const db = await initializedb();
    primaryDb = db;

    assert.equal(fs.existsSync(TEST_DB_PATH), true);

    const tables = (
        await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((row) => row.name);

    for (const table of [
        "users",
        "addresses",
        "password_resets",
        "service_categories",
        "services",
        "bookings",
        "customer_booking_cancellations",
        "booking_inspections",
        "booking_estimates",
        "booking_status_history",
        "booking_assignment_history",
        "customer_notifications",
        "booking_reschedule_history",
        "booking_reviews",
        "email_change_requests",
        "email_change_password_attempts",
        "email_outbox",
        "registration_email_verifications",
        "rate_limit_counters",
        "schema_migrations"
    ]) {
        assert.ok(tables.includes(table), `expected table ${table}`);
    }

    const versions = (
        await db.all("SELECT version FROM schema_migrations ORDER BY version")
    ).map((row) => row.version);

    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
});

test("booking_estimates has rejection_reason column and existing schema intact", async () => {
    const db = await initializedb();
    primaryDb = db;

    const estimateColumns = await db.all("PRAGMA table_info(booking_estimates)");
    const estimateColNames = estimateColumns.map((col) => col.name);
    assert.ok(
        estimateColNames.includes("rejection_reason"),
        "booking_estimates missing rejection_reason column"
    );

    const userColumns = await db.all("PRAGMA table_info(users)");
    const userColNames = userColumns.map((col) => col.name);
    for (const col of ["role", "is_active", "token_version", "email_verified"]) {
        assert.ok(userColNames.includes(col), `users table missing column: ${col}`);
    }

    const bookingColumns = await db.all("PRAGMA table_info(bookings)");
    const bookingColNames = bookingColumns.map((col) => col.name);
    assert.ok(bookingColNames.includes("provider_id"), "bookings table missing column: provider_id");

    const tables = (
        await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((row) => row.name);

    for (const table of [
        "booking_inspections",
        "booking_estimates",
        "booking_status_history",
        "booking_assignment_history"
    ]) {
        assert.ok(tables.includes(table), `expected table ${table}`);
    }

    const inspColumns = await db.all("PRAGMA table_info(booking_inspections)");
    const inspColNames = inspColumns.map((col) => col.name);
    assert.ok(inspColNames.includes("version"), "booking_inspections missing version column");

    assert.ok(estimateColNames.includes("version"), "booking_estimates missing version column");
    assert.ok(estimateColNames.includes("status"), "booking_estimates missing status column");

    const histColumns = await db.all("PRAGMA table_info(booking_status_history)");
    const histColNames = histColumns.map((col) => col.name);
    assert.ok(histColNames.includes("history_id"), "booking_status_history missing history_id column");

    const assignColumns = await db.all("PRAGMA table_info(booking_assignment_history)");
    const assignColNames = assignColumns.map((col) => col.name);
    assert.ok(assignColNames.includes("assignment_id"), "booking_assignment_history missing assignment_id column");
});

test("configures busy_timeout and foreign keys", async () => {
    const db = await initializedb();
    primaryDb = db;

    const busyTimeout = await db.get("PRAGMA busy_timeout");
    assert.equal(busyTimeout.timeout, 5000);

    const foreignKeys = await db.get("PRAGMA foreign_keys");
    assert.equal(foreignKeys.foreign_keys, 1);
});

test("production refuses to create a missing database file", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousDatabasePath = process.env.DATABASE_PATH;

    process.env.NODE_ENV = "production";
    process.env.DATABASE_PATH = path.join(
        TEST_DB_DIR,
        "missing-production-database.db"
    );

    try {
        assert.throws(
            () => initializedb.resolveDatabasePath(),
            /Production database file must already exist/
        );
    } finally {
        if (previousNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousNodeEnv;
        }

        if (previousDatabasePath === undefined) {
            delete process.env.DATABASE_PATH;
        } else {
            process.env.DATABASE_PATH = previousDatabasePath;
        }
    }
});

test("seeds the catalogue exactly once", async () => {
    const db = await initializedb();
    primaryDb = db;

    const categories = await db.get(
        "SELECT COUNT(*) AS count FROM service_categories"
    );
    const services = await db.get(
        "SELECT COUNT(*) AS count FROM services"
    );

    assert.equal(categories.count, 8);
    assert.equal(services.count, 36);
});

test("re-initialization does not advance AUTOINCREMENT ids", async () => {
    const db = await initializedb();
    primaryDb = db;
    const sequenceBefore = await db.all(
        "SELECT name, seq FROM sqlite_sequence ORDER BY name"
    );

    delete require.cache[require.resolve("../database/database")];
    const reinitializedb = require("../database/database");
    const secondDb = await reinitializedb();
    reinitializedDb = secondDb;

    try {
        const sequenceAfter = await secondDb.all(
            "SELECT name, seq FROM sqlite_sequence ORDER BY name"
        );

        assert.deepEqual(sequenceAfter, sequenceBefore);

        const categories = await secondDb.get(
            "SELECT COUNT(*) AS count FROM service_categories"
        );
        const services = await secondDb.get(
            "SELECT COUNT(*) AS count FROM services"
        );

        assert.equal(categories.count, 8);
        assert.equal(services.count, 36);
    } finally {
        await secondDb.close();
        reinitializedDb = null;
    }
});

test("real database is byte-identical after test initialization", (t) => {
    if (!realDatabaseExists) {
        t.skip("real database is absent");
        return;
    }

    assert.equal(sha256(REAL_DB_PATH), realDbHashBefore);
});
