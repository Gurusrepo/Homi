const migration = {
    version: 17,
    name: "registration_email_verification",
    runnerManaged: true,

    up: async (db) => {
        await db.exec(`
            ALTER TABLE users
            ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1
                CHECK (
                    typeof(email_verified) = 'integer'
                    AND email_verified IN (0, 1)
                );

            CREATE TABLE registration_email_verifications (
                user_id INTEGER PRIMARY KEY,
                otp_hash TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0
                    CHECK (
                        typeof(attempts) = 'integer'
                        AND attempts >= 0
                    ),
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                CHECK (expires_at > created_at),
                FOREIGN KEY (user_id)
                    REFERENCES users(user_id)
                    ON DELETE CASCADE
            );
        `);
    }
};

module.exports = migration;
