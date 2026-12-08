const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_DB_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-email-migration-${process.pid}-`)
);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "database.db");

process.env.DATABASE_PATH = TEST_DB_PATH;

const initializedb = require("../database/database");
const migration = require("../database/migrations/014_email_change_verification");

let db = null;

after(async () => {
    try {
        if (db) {
            await db.close();
        }
    } finally {
        fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
    }
});

test("migration 14 creates the email-change tables and indexes", async () => {
    db = await initializedb();

    const tables = (
        await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((row) => row.name);

    for (const table of [
        "email_change_requests",
        "email_change_password_attempts",
        "email_outbox"
    ]) {
        assert.ok(tables.includes(table), `expected table ${table}`);
    }

    const indexes = (
        await db.all("SELECT name FROM sqlite_master WHERE type = 'index'")
    ).map((row) => row.name);

    for (const index of [
        "ux_email_change_pending_user",
        "idx_email_change_target_recent",
        "idx_email_change_user_recent",
        "ux_users_email_lower",
        "idx_email_outbox_due",
        "idx_email_outbox_change",
        "idx_email_outbox_recipient_recent"
    ]) {
        assert.ok(indexes.includes(index), `expected index ${index}`);
    }

    const version = await db.get(
        "SELECT version, migration_name FROM schema_migrations WHERE version = 14"
    );
    assert.deepEqual(version, {
        version: 14,
        migration_name: "email_change_verification"
    });

    const integrity = await db.get("PRAGMA integrity_check");
    assert.equal(integrity.integrity_check, "ok");

    const foreignKeys = await db.all("PRAGMA foreign_key_check");
    assert.equal(foreignKeys.length, 0);
});

test("case-insensitive duplicate emails abort migration 14 without changes", async () => {
    const { open } = require("sqlite");
    const sqlite3 = require("sqlite3");
    const collisionPath = path.join(TEST_DB_DIR, "collision.db");

    const collisionDb = await open({
        filename: collisionPath,
        driver: sqlite3.Database
    });

    try {
        await collisionDb.exec(`
            CREATE TABLE users (
                user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                email VARCHAR NOT NULL UNIQUE
            );
            INSERT INTO users (email) VALUES ('Duplicate@Example.test');
            INSERT INTO users (email) VALUES ('duplicate@example.test');
        `);

        await assert.rejects(
            () => migration.up(collisionDb),
            /multiple casings/i
        );

        const tables = (
            await collisionDb.all(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
        ).map((row) => row.name);

        assert.equal(tables.includes("email_change_requests"), false);
        assert.equal(tables.includes("email_outbox"), false);
        assert.equal(tables.includes("email_change_password_attempts"), false);

        const users = await collisionDb.all(
            "SELECT email FROM users ORDER BY user_id"
        );
        assert.deepEqual(users, [
            { email: "Duplicate@Example.test" },
            { email: "duplicate@example.test" }
        ]);
    } finally {
        await collisionDb.close();
    }
});
