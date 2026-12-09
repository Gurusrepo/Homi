const migration = {
    version: 14,
    name: "email_change_verification",
    runnerManaged: true,

    up: async (db) => {
        // Adding a case-insensitive unique index would fail on existing
        // case-colliding accounts. Abort before any schema change so the
        // data can be reviewed instead of silently normalised.
        //
        // The runner owns the transaction, so this check and the DDL below
        // commit (or roll back) together with the schema_migrations row.
        const duplicates = await db.all(`
            SELECT lower(email) AS normalized, COUNT(*) AS total
            FROM users
            GROUP BY lower(email)
            HAVING total > 1
        `);

        if (duplicates.length > 0) {
            throw new Error(
                "Cannot enforce case-insensitive email uniqueness: " +
                `${duplicates.length} email address group(s) exist in ` +
                "multiple casings. Resolve these accounts before applying " +
                "migration 14."
            );
        }

        await db.exec(`
            CREATE TABLE email_change_requests (
                change_id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                request_nonce TEXT NOT NULL UNIQUE,
                previous_email TEXT NOT NULL,
                new_email TEXT NOT NULL,
                otp_hash TEXT,
                password_fingerprint TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN (
                        'PENDING',
                        'BLOCKED',
                        'CONSUMED',
                        'INVALIDATED',
                        'EXPIRED'
                    )),
                attempts INTEGER NOT NULL DEFAULT 0
                    CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                resolved_at INTEGER,
                CHECK (status <> 'BLOCKED' OR otp_hash IS NULL),
                CHECK (status = 'BLOCKED' OR otp_hash IS NOT NULL),
                FOREIGN KEY (user_id)
                    REFERENCES users(user_id)
                    ON DELETE CASCADE
            );

            CREATE UNIQUE INDEX ux_email_change_pending_user
                ON email_change_requests(user_id)
                WHERE status = 'PENDING';

            CREATE INDEX idx_email_change_target_recent
                ON email_change_requests(new_email, created_at DESC);

            CREATE INDEX idx_email_change_user_recent
                ON email_change_requests(user_id, created_at DESC);

            CREATE UNIQUE INDEX ux_users_email_lower
                ON users(lower(email));

            CREATE TABLE email_change_password_attempts (
                user_id INTEGER PRIMARY KEY,
                failed_count INTEGER NOT NULL DEFAULT 0
                    CHECK (
                        typeof(failed_count) = 'integer'
                        AND failed_count >= 0
                    ),
                window_started_at INTEGER NOT NULL,
                locked_until INTEGER,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (user_id)
                    REFERENCES users(user_id)
                    ON DELETE CASCADE
            );

            CREATE TABLE email_outbox (
                outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL
                    CHECK (kind IN (
                        'EMAIL_CHANGE_OTP',
                        'EMAIL_CHANGE_BLOCKED_NOTICE',
                        'EMAIL_CHANGE_COMPLETED_NOTICE'
                    )),
                recipient TEXT NOT NULL,
                dedupe_key TEXT NOT NULL UNIQUE,
                subject TEXT NOT NULL,
                body_ciphertext BLOB,
                body_iv BLOB,
                body_auth_tag BLOB,
                status TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN (
                        'PENDING',
                        'SENDING',
                        'SENT',
                        'FAILED'
                    )),
                attempts INTEGER NOT NULL DEFAULT 0
                    CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
                max_attempts INTEGER NOT NULL DEFAULT 3
                    CHECK (
                        typeof(max_attempts) = 'integer'
                        AND max_attempts >= 1
                    ),
                next_attempt_at INTEGER NOT NULL,
                lease_expires_at INTEGER,
                last_attempt_at INTEGER,
                provider_message_id TEXT,
                last_error TEXT,
                created_at INTEGER NOT NULL,
                sent_at INTEGER,
                related_change_id INTEGER,
                FOREIGN KEY (related_change_id)
                    REFERENCES email_change_requests(change_id)
                    ON DELETE SET NULL
            );

            CREATE INDEX idx_email_outbox_due
                ON email_outbox(status, next_attempt_at);

            CREATE INDEX idx_email_outbox_change
                ON email_outbox(related_change_id);

            CREATE INDEX idx_email_outbox_recipient_recent
                ON email_outbox(recipient, created_at DESC);
        `);
    }
};

module.exports = migration;
