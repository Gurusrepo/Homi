const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.resolve(__dirname, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const testDatabaseDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-booking-migration-${process.pid}-`)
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
const migration = require("../database/migrations/011_provider_confirmed_booking_status");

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

test("migration 011 preserves bookings and dependent foreign keys", async () => {
    db = await open({
        filename: testDatabasePath,
        driver: sqlite3.Database
    });
    await db.exec("PRAGMA foreign_keys = ON;");
    await db.exec(`
        CREATE TABLE users (user_id INTEGER PRIMARY KEY);
        CREATE TABLE services (service_id INTEGER PRIMARY KEY);
        CREATE TABLE addresses (address_id INTEGER PRIMARY KEY);
        CREATE TABLE bookings (
            booking_id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            service_id INTEGER NOT NULL,
            address_id INTEGER,
            address_label TEXT NOT NULL,
            street TEXT NOT NULL,
            city TEXT NOT NULL,
            state TEXT NOT NULL,
            pincode TEXT NOT NULL,
            landmark TEXT,
            description TEXT NOT NULL,
            preferred_date TEXT NOT NULL,
            preferred_time TEXT NOT NULL,
            booking_base_price REAL NOT NULL CHECK (booking_base_price >= 0),
            estimated_price REAL CHECK (estimated_price >= 0),
            final_price REAL CHECK (final_price >= 0),
            status TEXT NOT NULL DEFAULT 'BOOKING_REQUESTED'
                CHECK (status IN (
                    'BOOKING_REQUESTED', 'PROVIDER_ASSIGNED', 'INSPECTION',
                    'ESTIMATE_SUBMITTED', 'CUSTOMER_APPROVED',
                    'SERVICE_IN_PROGRESS', 'COMPLETED', 'CANCELLED'
                )),
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            provider_id INTEGER REFERENCES users(user_id),
            FOREIGN KEY (user_id) REFERENCES users(user_id),
            FOREIGN KEY (service_id) REFERENCES services(service_id),
            FOREIGN KEY (address_id) REFERENCES addresses(address_id)
                ON DELETE SET NULL
        );
        CREATE INDEX idx_bookings_user_id ON bookings(user_id);
        CREATE INDEX idx_bookings_address_id ON bookings(address_id);
        CREATE INDEX idx_bookings_status ON bookings(status);
        CREATE INDEX idx_bookings_provider_id ON bookings(provider_id);

        CREATE TABLE booking_status_history (
            history_id INTEGER PRIMARY KEY,
            booking_id INTEGER NOT NULL REFERENCES bookings(booking_id)
                ON DELETE CASCADE
        );
        CREATE TABLE booking_inspections (
            inspection_id INTEGER PRIMARY KEY,
            booking_id INTEGER NOT NULL REFERENCES bookings(booking_id)
                ON DELETE CASCADE
        );
        CREATE TABLE booking_estimates (
            estimate_id INTEGER PRIMARY KEY,
            booking_id INTEGER NOT NULL REFERENCES bookings(booking_id)
                ON DELETE CASCADE
        );
        CREATE TABLE booking_assignment_history (
            assignment_id INTEGER PRIMARY KEY,
            booking_id INTEGER NOT NULL REFERENCES bookings(booking_id)
                ON DELETE CASCADE
        );
        CREATE TABLE customer_booking_cancellations (
            cancellation_id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_id INTEGER NOT NULL UNIQUE,
            user_id INTEGER NOT NULL,
            reason_code TEXT NOT NULL,
            reason_details TEXT NOT NULL,
            review_status TEXT NOT NULL DEFAULT 'PENDING',
            reviewed_at DATETIME,
            review_notes TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (booking_id) REFERENCES bookings(booking_id)
                ON DELETE CASCADE,
            FOREIGN KEY (user_id) REFERENCES users(user_id)
                ON DELETE CASCADE
        );

        INSERT INTO users (user_id) VALUES (10), (20);
        INSERT INTO services (service_id) VALUES (30);
        INSERT INTO addresses (address_id) VALUES (40);
    `);
    await db.run(
        `INSERT INTO bookings (
            booking_id, user_id, service_id, address_id, address_label,
            street, city, state, pincode, description, preferred_date,
            preferred_time, booking_base_price, status, provider_id
        ) VALUES (77, 10, 30, 40, 'Home', '1 Test Street', 'Chennai',
                  'Tamil Nadu', '600001', 'Legacy booking', '2030-01-01',
                  '10:00', 250, 'PROVIDER_ASSIGNED', 20)`
    );
    await db.run("INSERT INTO booking_status_history VALUES (1, 77)");
    await db.run("INSERT INTO booking_inspections VALUES (1, 77)");
    await db.run("INSERT INTO booking_estimates VALUES (1, 77)");
    await db.run("INSERT INTO booking_assignment_history VALUES (1, 77)");
    await db.run(
        `INSERT INTO customer_booking_cancellations
         (booking_id, user_id, reason_code, reason_details)
         VALUES (77, 10, 'OTHER', 'Test cancellation')`
    );
    const previousHighWaterMark = 9000;
    await db.run(
        `INSERT INTO bookings (
            booking_id, user_id, service_id, address_id, address_label,
            street, city, state, pincode, description, preferred_date,
            preferred_time, booking_base_price
        ) VALUES (?, 10, 30, 40, 'Home', '1 Test Street', 'Chennai',
                  'Tamil Nadu', '600001', 'Deleted high booking',
                  '2030-01-02', '11:00', 250)`,
        previousHighWaterMark
    );
    await db.run(
        "DELETE FROM bookings WHERE booking_id = ?",
        previousHighWaterMark
    );

    await migration.up(db);

    const booking = await db.get(
        `SELECT booking_id, user_id, service_id, address_id, description,
                status, provider_id
         FROM bookings WHERE booking_id = 77`
    );
    assert.deepEqual(booking, {
        booking_id: 77,
        user_id: 10,
        service_id: 30,
        address_id: 40,
        description: "Legacy booking",
        status: "PROVIDER_ASSIGNED",
        provider_id: 20
    });

    const updated = await db.run(
        "UPDATE bookings SET status = 'PROVIDER_CONFIRMED' WHERE booking_id = 77"
    );
    assert.equal(updated.changes, 1);

    const nextBooking = await db.run(
        `INSERT INTO bookings (
            user_id, service_id, address_id, address_label, street, city,
            state, pincode, description, preferred_date, preferred_time,
            booking_base_price
        ) VALUES (10, 30, 40, 'Home', '1 Test Street', 'Chennai',
                  'Tamil Nadu', '600001', 'Next booking', '2030-01-03',
                  '12:00', 250)`
    );
    assert.ok(nextBooking.lastID > previousHighWaterMark);

    for (const table of [
        "booking_status_history",
        "booking_inspections",
        "booking_estimates",
        "booking_assignment_history",
        "customer_booking_cancellations"
    ]) {
        const row = await db.get(`SELECT booking_id FROM ${table} LIMIT 1`);
        assert.deepEqual(row, { booking_id: 77 });
    }

    const cancellationForeignKeys = await db.all(
        "PRAGMA foreign_key_list(customer_booking_cancellations)"
    );
    assert.ok(
        cancellationForeignKeys.some(
            ({ table, from, to, on_delete }) =>
                table === "bookings" &&
                from === "booking_id" &&
                to === "booking_id" &&
                on_delete === "CASCADE"
        )
    );

    const foreignKeyViolations = await db.all("PRAGMA foreign_key_check");
    assert.deepEqual(foreignKeyViolations, []);

    const indexes = await db.all(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bookings'"
    );
    assert.deepEqual(
        indexes.map(({ name }) => name).sort(),
        [
            "idx_bookings_address_id",
            "idx_bookings_provider_id",
            "idx_bookings_status",
            "idx_bookings_user_id"
        ]
    );
});
