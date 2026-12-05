
const migration = {
    version: 1,
    name: "address_integrity_constraints",

    up: async (db) => {

        // Validate existing data before migration
        const invalidAddresses = await db.get(`
            SELECT COUNT(*) AS count
            FROM addresses
            WHERE address_label IS NULL
               OR street IS NULL
               OR city IS NULL
               OR state IS NULL
               OR pincode IS NULL
               OR length(pincode) != 6
               OR pincode GLOB '*[^0-9]*'
        `);

        if (invalidAddresses.count > 0) {
            throw new Error(
                "Migration stopped: Invalid address records found"
            );
        }

        // Disable foreign-key enforcement outside transaction
        await db.exec("PRAGMA foreign_keys = OFF");

        try {

            await db.exec("BEGIN IMMEDIATE TRANSACTION");

            await db.exec(`
                CREATE TABLE addresses_new (
                    address_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    address_label VARCHAR NOT NULL,
                    street VARCHAR NOT NULL,
                    city VARCHAR NOT NULL,
                    state VARCHAR NOT NULL,
                    pincode VARCHAR NOT NULL
                        CHECK (
                            length(pincode) = 6
                            AND pincode NOT GLOB '*[^0-9]*'
                        ),
                    landmark VARCHAR,

                    FOREIGN KEY (user_id)
                        REFERENCES users(user_id)
                        ON DELETE CASCADE
                );
            `);

            // Copy existing records
            await db.exec(`
                INSERT INTO addresses_new (
                    address_id,
                    user_id,
                    address_label,
                    street,
                    city,
                    state,
                    pincode,
                    landmark
                )
                SELECT
                    address_id,
                    user_id,
                    address_label,
                    street,
                    city,
                    state,
                    pincode,
                    landmark
                FROM addresses;
            `);

            // Replace old table
            await db.exec("DROP TABLE addresses");

            await db.exec(`
                ALTER TABLE addresses_new
                RENAME TO addresses;
            `);

            // Restore index
            await db.exec(`
                CREATE INDEX idx_addresses_user_id
                ON addresses(user_id);
            `);

            // Check foreign-key integrity before committing
            const violations = await db.all(
                "PRAGMA foreign_key_check"
            );

            if (violations.length > 0) {
                throw new Error(
                    "Foreign-key violations detected during migration"
                );
            }

            await db.exec("COMMIT");

        } catch (error) {

            await db.exec("ROLLBACK");
            throw error;

        } finally {

            await db.exec("PRAGMA foreign_keys = ON");
        }
    }
};

module.exports = migration;
