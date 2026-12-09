const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { open } = require("sqlite");
const sqlite3 = require("sqlite3");

const { runMigrationSet } = require("../database/migrationRunner");

const TEST_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-migration-atomicity-${process.pid}-`)
);

after(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const openDatabase = async (name) => {
    const handle = await open({
        filename: path.join(TEST_DIR, name),
        driver: sqlite3.Database
    });

    await handle.run("PRAGMA foreign_keys = ON");
    return handle;
};

const tableExists = async (handle, name) => {
    const row = await handle.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [name]
    );

    return Boolean(row);
};

const failingMigration = {
    version: 900,
    name: "synthetic_atomic_failure",
    runnerManaged: true,
    up: async (db) => {
        await db.exec(`
            CREATE TABLE atomic_probe (
                probe_id INTEGER PRIMARY KEY AUTOINCREMENT,
                value TEXT
            );
        `);
        await db.run("INSERT INTO atomic_probe (value) VALUES ('partial')");
        throw new Error("synthetic migration failure");
    }
};

test("a failing runner-managed migration leaves no schema or version row", async () => {
    const db = await openDatabase("failure.db");

    try {
        await assert.rejects(
            () => runMigrationSet(db, [failingMigration]),
            /synthetic migration failure/
        );

        assert.equal(await tableExists(db, "atomic_probe"), false);

        const version = await db.get(
            "SELECT version FROM schema_migrations WHERE version = ?",
            [failingMigration.version]
        );
        assert.equal(version, undefined);
    } finally {
        await db.close();
    }
});

test("a failed migration can be retried successfully on the same database", async () => {
    const db = await openDatabase("recovery.db");

    try {
        await assert.rejects(
            () => runMigrationSet(db, [failingMigration]),
            /synthetic migration failure/
        );
        assert.equal(await tableExists(db, "atomic_probe"), false);

        const successMigration = {
            version: failingMigration.version,
            name: "synthetic_atomic_success",
            runnerManaged: true,
            up: async (handle) => {
                await handle.exec(`
                    CREATE TABLE atomic_probe (
                        probe_id INTEGER PRIMARY KEY AUTOINCREMENT,
                        value TEXT
                    );
                `);
            }
        };

        await runMigrationSet(db, [successMigration]);

        assert.equal(await tableExists(db, "atomic_probe"), true);

        const versions = await db.all(
            "SELECT version FROM schema_migrations WHERE version = ?",
            [successMigration.version]
        );
        assert.equal(versions.length, 1);

        const integrity = await db.get("PRAGMA integrity_check");
        assert.equal(integrity.integrity_check, "ok");
    } finally {
        await db.close();
    }
});

test("a legacy migration that owns its transaction still runs", async () => {
    const db = await openDatabase("legacy.db");

    try {
        const legacyMigration = {
            version: 901,
            name: "synthetic_legacy_owned",
            up: async (handle) => {
                await handle.exec("BEGIN IMMEDIATE;");
                try {
                    await handle.exec(`
                        CREATE TABLE legacy_probe (
                            probe_id INTEGER PRIMARY KEY AUTOINCREMENT
                        );
                    `);
                    await handle.exec("COMMIT;");
                } catch (error) {
                    await handle.exec("ROLLBACK;");
                    throw error;
                }
            }
        };

        await runMigrationSet(db, [legacyMigration]);

        assert.equal(await tableExists(db, "legacy_probe"), true);

        const version = await db.get(
            "SELECT migration_name FROM schema_migrations WHERE version = ?",
            [legacyMigration.version]
        );
        assert.equal(version.migration_name, "synthetic_legacy_owned");
    } finally {
        await db.close();
    }
});

test("a runner-managed migration cannot start a nested transaction", async () => {
    const db = await openDatabase("nested.db");

    try {
        const nestedMigration = {
            version: 902,
            name: "synthetic_nested_failure",
            runnerManaged: true,
            up: async (handle) => {
                await handle.exec("BEGIN IMMEDIATE;");
                await handle.exec(`
                    CREATE TABLE nested_probe (
                        probe_id INTEGER PRIMARY KEY AUTOINCREMENT
                    );
                `);
                await handle.exec("COMMIT;");
            }
        };

        await assert.rejects(
            () => runMigrationSet(db, [nestedMigration]),
            /cannot start a transaction within a transaction/
        );

        assert.equal(await tableExists(db, "nested_probe"), false);

        const version = await db.get(
            "SELECT version FROM schema_migrations WHERE version = ?",
            [nestedMigration.version]
        );
        assert.equal(version, undefined);
    } finally {
        await db.close();
    }
});

test("the rate-limit migration creates its table and expiry index", async () => {
    const db = await openDatabase("rate-limit-schema.db");
    const rateLimitMigration = require("../database/migrations/016_rate_limit_counters");

    try {
        await runMigrationSet(db, [rateLimitMigration]);

        assert.equal(await tableExists(db, "rate_limit_counters"), true);

        const columns = (
            await db.all("PRAGMA table_info(rate_limit_counters)")
        ).map((column) => column.name);
        assert.deepEqual(columns, [
            "bucket",
            "subject",
            "window_start",
            "expires_at",
            "hits",
            "updated_at"
        ]);

        const index = await db.get(
            `SELECT name
               FROM sqlite_master
              WHERE type = 'index'
                AND name = 'idx_rate_limit_counters_expires'`
        );
        assert.ok(index, "expected the expiry index to exist");

        const version = await db.get(
            "SELECT migration_name FROM schema_migrations WHERE version = ?",
            [rateLimitMigration.version]
        );
        assert.equal(version.migration_name, "rate_limit_counters");
    } finally {
        await db.close();
    }
});

test("the rate-limit migration rolls back its schema and version row on failure", async () => {
    const db = await openDatabase("rate-limit-rollback.db");
    const rateLimitMigration = require("../database/migrations/016_rate_limit_counters");

    const failingMigration = {
        version: 916,
        name: "synthetic_rate_limit_failure",
        runnerManaged: true,
        up: async (handle) => {
            await rateLimitMigration.up(handle);
            throw new Error("synthetic rate-limit migration failure");
        }
    };

    try {
        await assert.rejects(
            () => runMigrationSet(db, [failingMigration]),
            /synthetic rate-limit migration failure/
        );

        assert.equal(await tableExists(db, "rate_limit_counters"), false);

        const index = await db.get(
            `SELECT name
               FROM sqlite_master
              WHERE type = 'index'
                AND name = 'idx_rate_limit_counters_expires'`
        );
        assert.equal(index, undefined);

        const version = await db.get(
            "SELECT version FROM schema_migrations WHERE version = ?",
            [failingMigration.version]
        );
        assert.equal(version, undefined);
    } finally {
        await db.close();
    }
});

test("registration verification migration preserves existing users as verified", async () => {
    const db = await openDatabase("registration-verification.db");
    const migration = require("../database/migrations/017_registration_email_verification");

    try {
        await db.exec(`
            CREATE TABLE users (
                user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL
            );
            INSERT INTO users (email) VALUES ('existing@example.test');
        `);

        await runMigrationSet(db, [migration]);

        const existing = await db.get(
            "SELECT email_verified FROM users WHERE email = ?",
            ["existing@example.test"]
        );
        assert.deepEqual(existing, { email_verified: 1 });

        const user = await db.run(
            "INSERT INTO users (email, email_verified) VALUES (?, 0)",
            ["new@example.test"]
        );
        await db.run(
            `INSERT INTO registration_email_verifications
                (user_id, otp_hash, attempts, created_at, expires_at)
             VALUES (?, ?, 0, ?, ?)`,
            [user.lastID, "a".repeat(64), 1000, 601000]
        );

        await assert.rejects(
            () => db.run(
                "UPDATE users SET email_verified = 2 WHERE user_id = ?",
                [user.lastID]
            ),
            /CHECK constraint failed/
        );

        await db.run("DELETE FROM users WHERE user_id = ?", [user.lastID]);
        const verification = await db.get(
            `SELECT user_id
               FROM registration_email_verifications
              WHERE user_id = ?`,
            [user.lastID]
        );
        assert.equal(verification, undefined);

        const version = await db.get(
            "SELECT migration_name FROM schema_migrations WHERE version = 17"
        );
        assert.deepEqual(version, {
            migration_name: "registration_email_verification"
        });
        const integrity = await db.get("PRAGMA integrity_check");
        assert.equal(integrity.integrity_check, "ok");
        assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
    } finally {
        await db.close();
    }
});

test("registration verification migration rolls back schema and version on failure", async () => {
    const db = await openDatabase("registration-verification-rollback.db");
    const migration = require("../database/migrations/017_registration_email_verification");
    const failingMigration = {
        ...migration,
        up: async (handle) => {
            await migration.up(handle);
            throw new Error("synthetic registration verification failure");
        }
    };

    try {
        await db.exec(`
            CREATE TABLE users (
                user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL
            );
        `);

        await assert.rejects(
            () => runMigrationSet(db, [failingMigration]),
            /synthetic registration verification failure/
        );
        assert.equal(
            await tableExists(db, "registration_email_verifications"),
            false
        );
        const columns = (
            await db.all("PRAGMA table_info(users)")
        ).map((column) => column.name);
        assert.equal(columns.includes("email_verified"), false);
        assert.equal(
            await db.get(
                "SELECT version FROM schema_migrations WHERE version = 17"
            ),
            undefined
        );
    } finally {
        await db.close();
    }
});
