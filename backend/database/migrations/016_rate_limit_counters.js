const migration = {
    version: 16,
    name: "rate_limit_counters",
    runnerManaged: true,

    up: async (db) => {
        // Additive table only. Subjects are HMAC digests, never raw emails,
        // usernames or IP addresses. The runner owns the transaction so the
        // table, the index and the schema_migrations row commit together.
        await db.exec(`
            CREATE TABLE rate_limit_counters (
                bucket TEXT NOT NULL,
                subject TEXT NOT NULL,
                window_start INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                hits INTEGER NOT NULL DEFAULT 0
                    CHECK (
                        typeof(hits) = 'integer'
                        AND hits >= 0
                    ),
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (bucket, subject, window_start)
            ) WITHOUT ROWID;

            CREATE INDEX idx_rate_limit_counters_expires
                ON rate_limit_counters(expires_at);
        `);
    }
};

module.exports = migration;
