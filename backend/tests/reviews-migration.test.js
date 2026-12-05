const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.resolve(__dirname, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const testDatabaseDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-review-migration-${process.pid}-`)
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
const migration = require("../database/migrations/013_booking_reviews");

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

test("migration 013 creates constrained booking reviews", async () => {
    db = await open({
        filename: testDatabasePath,
        driver: sqlite3.Database
    });
    await db.exec("PRAGMA foreign_keys = ON;");
    await db.exec(`
        CREATE TABLE users (user_id INTEGER PRIMARY KEY);
        CREATE TABLE bookings (booking_id INTEGER PRIMARY KEY);
        INSERT INTO users (user_id) VALUES (10), (20);
        INSERT INTO bookings (booking_id) VALUES (77), (78);
    `);

    await migration.up(db);

    const reviewColumns = await db.all(
        "PRAGMA table_info(booking_reviews)"
    );
    assert.deepEqual(
        reviewColumns.map(({ name }) => name),
        [
            "review_id",
            "booking_id",
            "customer_id",
            "rating",
            "comment",
            "created_at"
        ]
    );

    const foreignKeys = await db.all(
        "PRAGMA foreign_key_list(booking_reviews)"
    );
    assert.ok(
        foreignKeys.some(
            ({ table, from, to, on_delete }) =>
                table === "bookings" &&
                from === "booking_id" &&
                to === "booking_id" &&
                on_delete === "CASCADE"
        )
    );
    assert.ok(
        foreignKeys.some(
            ({ table, from, to, on_delete }) =>
                table === "users" &&
                from === "customer_id" &&
                to === "user_id" &&
                on_delete === "CASCADE"
        )
    );

    const indexes = await db.all(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND tbl_name = 'booking_reviews'
         ORDER BY name`
    );
    assert.deepEqual(
        indexes.map(({ name }) => name),
        [
            "idx_booking_reviews_customer_created",
            "sqlite_autoindex_booking_reviews_1"
        ]
    );

    await db.run(
        `INSERT INTO booking_reviews
         (booking_id, customer_id, rating, comment)
         VALUES (77, 10, 5, 'Great service')`
    );

    const stored = await db.get(
        `SELECT booking_id, customer_id, rating, comment
         FROM booking_reviews
         WHERE booking_id = 77`
    );
    assert.deepEqual(stored, {
        booking_id: 77,
        customer_id: 10,
        rating: 5,
        comment: "Great service"
    });

    for (const rating of [0, 6, 3.5]) {
        await assert.rejects(
            db.run(
                `INSERT INTO booking_reviews
                 (booking_id, customer_id, rating, comment)
                 VALUES (78, 10, ?, 'Invalid rating')`,
                [rating]
            ),
            /CHECK constraint failed/
        );
    }

    for (const comment of ["", "   ", "x".repeat(601)]) {
        await assert.rejects(
            db.run(
                `INSERT INTO booking_reviews
                 (booking_id, customer_id, rating, comment)
                 VALUES (78, 10, 5, ?)`,
                [comment]
            ),
            /CHECK constraint failed/
        );
    }

    await assert.rejects(
        db.run(
            `INSERT INTO booking_reviews
             (booking_id, customer_id, rating, comment)
             VALUES (999, 10, 5, 'Unknown booking')`
        ),
        /FOREIGN KEY constraint failed/
    );

    await assert.rejects(
        db.run(
            `INSERT INTO booking_reviews
             (booking_id, customer_id, rating, comment)
             VALUES (78, 999, 5, 'Unknown customer')`
        ),
        /FOREIGN KEY constraint failed/
    );

    await assert.rejects(
        db.run(
            `INSERT INTO booking_reviews
             (booking_id, customer_id, rating, comment)
             VALUES (77, 20, 4, 'Duplicate booking review')`
        ),
        /UNIQUE constraint failed/
    );

    await db.run("DELETE FROM bookings WHERE booking_id = 77;");
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM booking_reviews WHERE booking_id = 77"
        )).count,
        0
    );

    await db.run(
        `INSERT INTO booking_reviews
         (booking_id, customer_id, rating, comment)
         VALUES (78, 20, 4, ?)`,
        ["y".repeat(600)]
    );
    await db.run("DELETE FROM users WHERE user_id = 20;");
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM booking_reviews WHERE customer_id = 20"
        )).count,
        0
    );

    assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
});
