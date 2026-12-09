const crypto = require("node:crypto");

const initializedb = require("../database/database");
const { getRateLimitConfig } = require("./rateLimitConfig");

const UPSERT_WITH_RETURNING = `
    INSERT INTO rate_limit_counters
        (bucket, subject, window_start, expires_at, hits, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT(bucket, subject, window_start)
    DO UPDATE SET
        hits = rate_limit_counters.hits + 1,
        updated_at = excluded.updated_at
    RETURNING hits
`;

const UPSERT_WITHOUT_RETURNING = `
    INSERT INTO rate_limit_counters
        (bucket, subject, window_start, expires_at, hits, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT(bucket, subject, window_start)
    DO UPDATE SET
        hits = rate_limit_counters.hits + 1,
        updated_at = excluded.updated_at
`;

const SELECT_HITS = `
    SELECT hits
      FROM rate_limit_counters
     WHERE bucket = ?
       AND subject = ?
       AND window_start = ?
`;

const DELETE_SUBJECT = `
    DELETE FROM rate_limit_counters
     WHERE bucket = ?
       AND subject = ?
`;

const DELETE_EXPIRED = `
    DELETE FROM rate_limit_counters
     WHERE expires_at <= ?
`;

const normalizeValue = (value) => String(value).trim();

const normalizeIp = (ip) => {
    if (typeof ip !== "string" || !ip.trim()) {
        return "unknown";
    }

    const value = ip.trim().toLowerCase();

    // Express can report IPv4-mapped IPv6 addresses; treat them as IPv4 so
    // the same client maps to one subject.
    if (value.startsWith("::ffff:") && value.includes(".")) {
        return value.slice(7);
    }

    // Canonicalize compressed IPv6 forms so equivalent addresses hash alike.
    if (value.includes(":")) {
        try {
            const parsed = new URL(`http://[${value}]`);
            if (parsed.hostname) {
                return parsed.hostname;
            }
        } catch {
            // Fall back to the trimmed value if URL parsing fails.
        }
    }

    return value;
};

const subjectHash = (kind, value) => {
    const config = getRateLimitConfig();

    return crypto
        .createHmac("sha256", config.secret)
        .update(`${kind}:${normalizeValue(value)}`)
        .digest("hex");
};

const createRule = (
    bucket,
    subject,
    limit,
    windowSeconds,
    { enforceWhenDisabled = false } = {}
) => ({
    bucket,
    subject,
    limit,
    windowMs: windowSeconds * 1000,
    ...(enforceWhenDisabled ? { enforceWhenDisabled: true } : {})
});

const validateRule = ({ bucket, subject, limit, windowMs }) => {
    if (typeof bucket !== "string" || !bucket) {
        throw new Error("Rate-limit bucket is required");
    }

    if (typeof subject !== "string" || !subject) {
        throw new Error("Rate-limit subject is required");
    }

    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("Rate-limit limit must be a positive integer");
    }

    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
        throw new Error("Rate-limit windowMs must be a positive integer");
    }
};

const disabledResult = (limit, windowMs, now) => {
    const windowStart = Math.floor(now / windowMs) * windowMs;

    return {
        allowed: true,
        hits: 0,
        remaining: limit,
        retryAfterSeconds: 0,
        windowStart,
        expiresAt: windowStart + windowMs,
        disabled: true
    };
};

const incrementCounter = async (db, { bucket, subject, limit, windowMs }, now) => {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const expiresAt = windowStart + windowMs;
    let hits;

    try {
        const row = await db.get(UPSERT_WITH_RETURNING, [
            bucket,
            subject,
            windowStart,
            expiresAt,
            now
        ]);

        hits = Number(row.hits);
    } catch (error) {
        // SQLite versions before 3.35 do not support RETURNING. The failed
        // statement is atomic, so it is safe to retry without RETURNING.
        if (!/RETURNING|syntax error/i.test(String(error && error.message))) {
            throw error;
        }

        await db.run(UPSERT_WITHOUT_RETURNING, [
            bucket,
            subject,
            windowStart,
            expiresAt,
            now
        ]);

        const row = await db.get(SELECT_HITS, [
            bucket,
            subject,
            windowStart
        ]);

        hits = Number(row.hits);
    }

    const allowed = hits <= limit;

    return {
        allowed,
        hits,
        remaining: Math.max(0, limit - hits),
        retryAfterSeconds: allowed
            ? 0
            : Math.max(1, Math.ceil((expiresAt - now) / 1000)),
        windowStart,
        expiresAt
    };
};

const readCounter = async (db, { bucket, subject, limit, windowMs }, now) => {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const expiresAt = windowStart + windowMs;
    const row = await db.get(SELECT_HITS, [bucket, subject, windowStart]);
    const hits = row ? Number(row.hits) : 0;
    const allowed = hits < limit;

    return {
        allowed,
        hits,
        remaining: Math.max(0, limit - hits),
        retryAfterSeconds: allowed
            ? 0
            : Math.max(1, Math.ceil((expiresAt - now) / 1000)),
        windowStart,
        expiresAt
    };
};

// Atomically increment the counter for the current fixed window and report
// whether the request is still within the limit. The Nth request is allowed;
// N+1 and later are rejected.
const consume = async ({
    bucket,
    subject,
    limit,
    windowMs,
    enforceWhenDisabled = false,
    now = Date.now()
}) => {
    validateRule({ bucket, subject, limit, windowMs });

    const config = getRateLimitConfig();

    if (!config.enabled && !enforceWhenDisabled) {
        return disabledResult(limit, windowMs, now);
    }

    const db = await initializedb();

    return incrementCounter(db, { bucket, subject, limit, windowMs }, now);
};

// Increment mandatory security budgets inside an already-open transaction.
const consumeWithDb = async (db, rule, { now = Date.now() } = {}) => {
    validateRule(rule);
    return incrementCounter(db, rule, now);
};

// Read the current window without incrementing it. Used as a cheap pre-check
// before an expensive password comparison. The authoritative check still
// happens through consume().
const peek = async ({
    bucket,
    subject,
    limit,
    windowMs,
    enforceWhenDisabled = false,
    now = Date.now()
}) => {
    validateRule({ bucket, subject, limit, windowMs });

    const config = getRateLimitConfig();

    if (!config.enabled && !enforceWhenDisabled) {
        return disabledResult(limit, windowMs, now);
    }

    const db = await initializedb();
    return readCounter(db, { bucket, subject, limit, windowMs }, now);
};

const peekWithDb = async (db, rule, { now = Date.now() } = {}) => {
    validateRule(rule);
    return readCounter(db, rule, now);
};

const consumeMany = async (rules, { now = Date.now() } = {}) => {
    let allowed = true;
    let retryAfterSeconds = 0;

    for (const rule of rules) {
        const result = await consume({ ...rule, now });

        if (!result.allowed) {
            allowed = false;
            retryAfterSeconds = Math.max(
                retryAfterSeconds,
                result.retryAfterSeconds
            );
        }
    }

    return { allowed, retryAfterSeconds };
};

const reset = async ({ bucket, subject }) => {
    if (typeof bucket !== "string" || !bucket) {
        throw new Error("Rate-limit bucket is required");
    }

    if (typeof subject !== "string" || !subject) {
        throw new Error("Rate-limit subject is required");
    }

    const db = await initializedb();

    await db.run(DELETE_SUBJECT, [bucket, subject]);
};

// Reset a counter through an already-open database handle. This is used while
// the queued facade's exclusive slot is still held, where re-entering the
// queue would wait on itself and time out.
const resetWithDb = async (db, { bucket, subject }) => {
    if (typeof bucket !== "string" || !bucket) {
        throw new Error("Rate-limit bucket is required");
    }

    if (typeof subject !== "string" || !subject) {
        throw new Error("Rate-limit subject is required");
    }

    await db.run(DELETE_SUBJECT, [bucket, subject]);
};

const pruneExpired = async ({ now = Date.now() } = {}) => {
    const db = await initializedb();
    const result = await db.run(DELETE_EXPIRED, [now]);

    return result.changes || 0;
};

let cleanupTimer = null;
let cleanupRunning = false;

function stopRateLimitCleanup() {
    if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
    }
    cleanupRunning = false;
}

const startRateLimitCleanup = () => {
    if (cleanupTimer) {
        return stopRateLimitCleanup;
    }

    const config = getRateLimitConfig();
    const intervalMs =
        Math.max(60, config.cleanupIntervalSeconds) * 1000;

    cleanupTimer = setInterval(() => {
        if (cleanupRunning) {
            return;
        }
        cleanupRunning = true;
        pruneExpired()
            .catch((error) => {
                console.error(
                    "Rate-limit cleanup failed:",
                    error.message
                );
            })
            .finally(() => {
                cleanupRunning = false;
            });
    }, intervalMs);

    if (typeof cleanupTimer.unref === "function") {
        cleanupTimer.unref();
    }

    return stopRateLimitCleanup;
};

module.exports = {
    consume,
    consumeWithDb,
    consumeMany,
    peek,
    peekWithDb,
    reset,
    resetWithDb,
    pruneExpired,
    startRateLimitCleanup,
    stopRateLimitCleanup,
    subjectHash,
    normalizeIp,
    createRule
};
