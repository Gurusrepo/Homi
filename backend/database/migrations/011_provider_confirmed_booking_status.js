const migration = {
    version: 11,
    name: "provider_confirmed_booking_status",

    up: async (db) => {
        let transactionStarted = false;

        try {
            await db.exec("PRAGMA foreign_keys = OFF;");
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            const previousBookingSequence = await db.get(
                "SELECT seq FROM sqlite_sequence WHERE name = 'bookings'"
            );
            const previousHighWaterMark = previousBookingSequence
                ? previousBookingSequence.seq
                : 0;

            await db.exec(`
                CREATE TABLE bookings_new (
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
                    booking_base_price REAL NOT NULL
                        CHECK (booking_base_price >= 0),
                    estimated_price REAL
                        CHECK (estimated_price >= 0),
                    final_price REAL
                        CHECK (final_price >= 0),
                    status TEXT NOT NULL DEFAULT 'BOOKING_REQUESTED'
                        CHECK (status IN (
                            'BOOKING_REQUESTED',
                            'PROVIDER_ASSIGNED',
                            'PROVIDER_CONFIRMED',
                            'INSPECTION',
                            'ESTIMATE_SUBMITTED',
                            'CUSTOMER_APPROVED',
                            'SERVICE_IN_PROGRESS',
                            'COMPLETED',
                            'CANCELLED'
                        )),
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    provider_id INTEGER REFERENCES users(user_id),
                    FOREIGN KEY (user_id)
                        REFERENCES users(user_id),
                    FOREIGN KEY (service_id)
                        REFERENCES services(service_id),
                    FOREIGN KEY (address_id)
                        REFERENCES addresses(address_id)
                        ON DELETE SET NULL
                );
            `);

            await db.exec(`
                INSERT INTO bookings_new (
                    booking_id, user_id, service_id, address_id,
                    address_label, street, city, state, pincode, landmark,
                    description, preferred_date, preferred_time,
                    booking_base_price, estimated_price, final_price,
                    status, created_at, updated_at, provider_id
                )
                SELECT
                    booking_id, user_id, service_id, address_id,
                    address_label, street, city, state, pincode, landmark,
                    description, preferred_date, preferred_time,
                    booking_base_price, estimated_price, final_price,
                    status, created_at, updated_at, provider_id
                FROM bookings;
            `);

            await db.exec("DROP TABLE bookings;");
            await db.exec("ALTER TABLE bookings_new RENAME TO bookings;");

            const rebuiltBookingSequence = await db.get(
                "SELECT seq FROM sqlite_sequence WHERE name = 'bookings'"
            );
            const rebuiltHighWaterMark = rebuiltBookingSequence
                ? rebuiltBookingSequence.seq
                : 0;

            if (previousHighWaterMark > rebuiltHighWaterMark) {
                const updateResult = await db.run(
                    "UPDATE sqlite_sequence SET seq = ? WHERE name = 'bookings'",
                    previousHighWaterMark
                );

                if (updateResult.changes === 0) {
                    await db.run(
                        "INSERT INTO sqlite_sequence (name, seq) VALUES ('bookings', ?)",
                        previousHighWaterMark
                    );
                }
            }

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_bookings_user_id
                ON bookings(user_id);
            `);
            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_bookings_address_id
                ON bookings(address_id);
            `);
            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_bookings_status
                ON bookings(status);
            `);
            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_bookings_provider_id
                ON bookings(provider_id);
            `);

            await db.exec("COMMIT;");
            transactionStarted = false;
        } catch (error) {
            if (transactionStarted) {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            }
            throw error;
        } finally {
            await db.exec("PRAGMA foreign_keys = ON;");
        }
    }
};

module.exports = migration;
