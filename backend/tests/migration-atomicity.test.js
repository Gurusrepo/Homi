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
