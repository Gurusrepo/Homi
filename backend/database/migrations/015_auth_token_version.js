const migration = {
    version: 15,
    name: "auth_token_version",
    runnerManaged: true,

    up: async (db) => {
        // Additive column only: existing accounts receive version 0, which is
        // also the value assumed for JWTs issued before this migration.
        await db.exec(`
            ALTER TABLE users
            ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0
                CHECK (
                    typeof(token_version) = 'integer'
                    AND token_version >= 0
                );
        `);
    }
};

module.exports = migration;
