const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.resolve(__dirname, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const testDatabaseDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-notification-migration-${process.pid}-`)
);
const testDatabasePath = path.join(testDatabaseDirectory, "database.db");

process.env.DATABASE_PATH = testDatabasePath;

const assertSafeDatabasePath = require("./helpers/database-path-safety");
assertSafeDatabasePath(
    testDatabasePath,
    testDatabaseDirectory,
    realDatabasePath
);

const { open } = require("sqlite");
const sqlite3 = require("sqlite3");
const migration = require("../database/migrations/012_customer_notifications");

let db;

after(async () => {
    try {
        if (db) {
            await db.close();
        }
    } finally {
        fs.rmSync(testDatabaseDirectory, { recursive: true, force: true });
    }
});

test("migration 012 creates constrained notification and reschedule tables", async () => {
    db = await open({
        filename: testDatabasePath,
        driver: sqlite3.Database
    });
    await db.exec("PRAGMA foreign_keys = ON;");
    await db.exec(`
        CREATE TABLE users (user_id INTEGER PRIMARY KEY);
        CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY);
        INSERT INTO users (user_id) VALUES (10), (20);
        INSERT INTO bookings (booking_id) VALUES (77);
    `);

    await migration.up(db);

    const notificationColumns = await db.all(
        "PRAGMA table_info(customer_notifications)"
    );
    assert.deepEqual(
        notificationColumns.map(({ name }) => name),
        [
            "notification_id",
            "customer_id",
            "type",
            "title",
            "message",
            "booking_id",
            "event_key",
            "is_read",
            "created_at",
            "read_at"
        ]
    );

    const notificationForeignKeys = await db.all(
        "PRAGMA foreign_key_list(customer_notifications)"
    );
    assert.ok(
        notificationForeignKeys.some(
            ({ table, from, to, on_delete }) =>
                table === "users" &&
                from === "customer_id" &&
                to === "user_id" &&
                on_delete === "CASCADE"
        )
    );
    assert.ok(
        notificationForeignKeys.some(
            ({ table, from, to, on_delete }) =>
                table === "bookings" &&
                from === "booking_id" &&
                to === "booking_id" &&
                on_delete === "SET NULL"
        )
    );

    const rescheduleColumns = await db.all(
        "PRAGMA table_info(booking_reschedule_history)"
    );
    assert.deepEqual(
        rescheduleColumns.map(({ name }) => name),
        [
            "reschedule_id",
            "booking_id",
            "previous_date",
            "previous_time",
            "new_date",
            "new_time"
        ]
    );

    const rescheduleForeignKeys = await db.all(
        "PRAGMA foreign_key_list(booking_reschedule_history)"
    );
    assert.ok(
        rescheduleForeignKeys.some(
            ({ table, from, to, on_delete }) =>
                table === "bookings" &&
                from === "booking_id" &&
                to === "booking_id" &&
                on_delete === "CASCADE"
        )
    );
    const rescheduleIndexes = await db.all(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND tbl_name = 'booking_reschedule_history'`
    );
    assert.deepEqual(
        rescheduleIndexes.map(({ name }) => name),
        ["idx_booking_reschedule_history_booking"]
    );

    const indexes = await db.all(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND tbl_name = 'customer_notifications'
         ORDER BY name`
    );
    assert.deepEqual(
        indexes.map(({ name }) => name),
        [
            "idx_customer_notifications_booking",
            "idx_customer_notifications_customer_created",
            "idx_customer_notifications_unread",
            "sqlite_autoindex_customer_notifications_1"
        ]
    );

    await db.run(
        `INSERT INTO customer_notifications
         (customer_id, type, title, message, booking_id, event_key)
         VALUES (10, 'BOOKING_CREATED', 'Created', 'Booking created', 77, 'bookings:77:BOOKING_CREATED')`
    );
    await db.run(
        `INSERT INTO booking_reschedule_history
         (booking_id, previous_date, previous_time, new_date, new_time)
         VALUES (77, '2030-01-01', '10:00', '2030-01-02', '11:00')`
    );

    await db.exec("DELETE FROM bookings WHERE booking_id = 77;");
    assert.deepEqual(
        await db.get(
            `SELECT booking_id FROM customer_notifications
             WHERE event_key = 'bookings:77:BOOKING_CREATED'`
        ),
        { booking_id: null }
    );
    assert.equal(
        (await db.get("SELECT COUNT(*) AS count FROM booking_reschedule_history")).count,
        0
    );

    await db.run(
        `INSERT INTO customer_notifications
         (customer_id, type, title, message, event_key)
         VALUES (20, 'BOOKING_CREATED', 'Created', 'Booking created', 'bookings:78:BOOKING_CREATED')`
    );
    await db.exec("DELETE FROM users WHERE user_id = 20;");
    assert.equal(
        (await db.get(
            `SELECT COUNT(*) AS count FROM customer_notifications
             WHERE event_key = 'bookings:78:BOOKING_CREATED'`
        )).count,
        0
    );

    await assert.rejects(
        db.run(
            `INSERT INTO customer_notifications
             (customer_id, type, title, message, event_key)
             VALUES (10, 'UNKNOWN_EVENT', 'Invalid', 'Invalid type',
                     'invalid:type')`
        ),
        /CHECK constraint failed/
    );
    await assert.rejects(
        db.run(
            `INSERT INTO customer_notifications
             (customer_id, type, title, message, event_key, is_read)
             VALUES (10, 'BOOKING_CREATED', 'Invalid', 'Invalid read state',
                     'invalid:read-state', 2)`
        ),
        /CHECK constraint failed/
    );
    await assert.rejects(
        db.run(
            `INSERT INTO customer_notifications
             (customer_id, type, title, message, event_key)
             VALUES (10, 'BOOKING_CREATED', 'Duplicate', 'Duplicate event',
                     'bookings:77:BOOKING_CREATED')`
        ),
        /UNIQUE constraint failed/
    );
});
