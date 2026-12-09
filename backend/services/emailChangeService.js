const crypto = require("crypto");
const bcrypt = require("bcrypt");

const initializedb = require("../database/database");
const { getEmailConfig } = require("./emailConfig");
const { getRateLimitConfig } = require("./rateLimitConfig");
const {
    subjectHash,
    consume,
    createRule
} = require("./rateLimitService");
const emailService = require("./emailService");
const { enqueueEmail, retirePendingOtpForChanges } = require("./emailOutbox");

const GENERIC_REQUEST_MESSAGE =
    "If this address can be used, a verification code has been sent.";
const GENERIC_INVALID_MESSAGE = "Invalid or expired verification code.";
const LOCKED_MESSAGE = "Too many password attempts. Try again later.";
const RATE_LIMIT_MESSAGE = "Too many requests. Please try again later.";
const CONFLICT_RETRY_MESSAGE =
    "The account changed while verifying. Please request a new code.";
const PASSWORD_CHANGED_MESSAGE =
    "Your password changed. Please start a new email change request.";
const ACCOUNT_CHANGED_MESSAGE =
    "Your account changed while processing. Please try again.";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let afterPasswordCompareHook = null;

const _testHooks = {
    setAfterPasswordCompare(handler) {
        if (process.env.NODE_ENV !== "test") {
            throw new Error("Email change test hooks are disabled");
        }

        afterPasswordCompareHook =
            typeof handler === "function" ? handler : null;
    },
    reset() {
        afterPasswordCompareHook = null;
    }
};

const runAfterPasswordCompareHook = async () => {
    if (afterPasswordCompareHook) {
        await afterPasswordCompareHook();
    }
};

const normalizeEmail = (value) => {
    if (typeof value !== "string") {
        return null;
    }

    const trimmed = value.trim().toLowerCase();

    if (!trimmed || trimmed.length > 254 || !EMAIL_PATTERN.test(trimmed)) {
        return null;
    }

    return trimmed;
};

const fingerprintPassword = (passwordHash) =>
    crypto.createHash("sha256").update(passwordHash, "utf8").digest("hex");

const hashOtp = (nonce, otp) =>
    crypto
        .createHmac("sha256", getEmailConfig().secrets.otpSecret)
        .update(`${nonce}:${otp}`)
        .digest("hex");

const safeCompareHex = (left, right) => {
    const leftBuffer = Buffer.from(left, "hex");
    const rightBuffer = Buffer.from(right, "hex");

    return (
        leftBuffer.length === rightBuffer.length &&
        leftBuffer.length > 0 &&
        crypto.timingSafeEqual(leftBuffer, rightBuffer)
    );
};

const retryAfterSeconds = (until, now) =>
    Math.max(1, Math.ceil((until - now) / 1000));

const isUniqueEmailViolation = (error) => {
    const message = (error && error.message) || "";
    return (
        message.includes("UNIQUE constraint failed") && /email/i.test(message)
    );
};

const guard = async (work) => {
    try {
        return await work();
    } catch (error) {
        if (isUniqueEmailViolation(error)) {
            return {
                status: 409,
                body: { message: CONFLICT_RETRY_MESSAGE }
            };
        }

        if (initializedb.isTransactionConflict(error)) {
            return {
                status: 503,
                body: { message: "Unable to process, please retry" }
            };
        }

        throw error;
    }
};

// Persistent counters are consumed before the workflow transaction so the
// queued database facade is never re-entered from inside a transaction. A
// limiter storage failure is fail-closed: the request is refused with 503.
const applyPersistentLimits = async (rules) => {
    try {
        let retryAfter = 0;

        for (const rule of rules) {
            const result = await consume(rule);

            if (!result.allowed) {
                retryAfter = Math.max(
                    retryAfter,
                    result.retryAfterSeconds
                );
            }
        }

        if (retryAfter > 0) {
            return {
                status: 429,
                retryAfterSeconds: retryAfter,
                body: { message: RATE_LIMIT_MESSAGE }
            };
        }

        return null;
    } catch (error) {
        console.error(
            "Email change rate limiter failure:",
            error.message
        );
        return {
            status: 503,
            body: { message: "Unable to process, please retry" }
        };
    }
};

const maybeEnqueueBlockedNotice = async (
    db,
    { newEmail, relatedChangeId = null, now }
) => {
    const config = getEmailConfig();

    if (config.notice.maxPerDay <= 0) {
        return;
    }

    const dayKey = new Date(now).toISOString().slice(0, 10);
    const dedupeKey =
        `blocked:${crypto
            .createHash("sha256")
            .update(newEmail, "utf8")
            .digest("hex")}:${dayKey}`;

    const recent = await db.get(
        `SELECT COUNT(*) AS total
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_BLOCKED_NOTICE'
            AND recipient = ?
            AND created_at > ?`,
        [newEmail, now - 24 * 60 * 60 * 1000]
    );

    if (Number(recent && recent.total) >= config.notice.maxPerDay) {
        return;
    }

    const message = emailService.buildBlockedNoticeEmail();

    await enqueueEmail(db, {
        kind: "EMAIL_CHANGE_BLOCKED_NOTICE",
        recipient: newEmail,
        subject: message.subject,
        text: message.text,
        dedupeKey,
        relatedChangeId,
        now
    });
};

const recordPasswordFailure = async (db, { userId, attempts, now }) => {
    const config = getEmailConfig();
    const windowMs = config.otp.passwordWindowSeconds * 1000;
    const lockMs = config.otp.passwordLockSeconds * 1000;

    const windowExpired =
        !attempts || now - attempts.window_started_at >= windowMs;
    const lockExpired =
        attempts &&
        attempts.locked_until !== null &&
        attempts.locked_until <= now;

    const reset = windowExpired || lockExpired;
    const base = reset ? 0 : attempts.failed_count;
    const windowStart = reset ? now : attempts.window_started_at;
    const failedCount = base + 1;
    const lockedUntil =
        failedCount >= config.otp.passwordMaxFailures ? now + lockMs : null;

    await db.run(
        `INSERT INTO email_change_password_attempts (
            user_id, failed_count, window_started_at, locked_until, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            failed_count = excluded.failed_count,
            window_started_at = excluded.window_started_at,
            locked_until = excluded.locked_until,
            updated_at = excluded.updated_at`,
        [userId, failedCount, windowStart, lockedUntil, now]
    );

    if (lockedUntil) {
        return {
            status: 429,
            retryAfterSeconds: retryAfterSeconds(lockedUntil, now),
            body: { message: LOCKED_MESSAGE }
        };
    }

    return {
        status: 401,
        body: { message: "Current password is incorrect." }
    };
};

const requestEmailChange = async (userId, input = {}, context = {}) =>
    guard(async () => {
        const config = getEmailConfig();

        if (!config.featureEnabled) {
            return {
                status: 503,
                body: { message: "Email changes are currently unavailable." }
            };
        }

        const newEmail = normalizeEmail(input.new_email);
        const currentPassword = input.current_password;

        if (!newEmail) {
            return {
                status: 400,
                body: { message: "A valid new email address is required." }
            };
        }

        if (
            typeof currentPassword !== "string" ||
            !currentPassword ||
            currentPassword.length > 1024
        ) {
            return {
                status: 400,
                body: { message: "Current password is required." }
            };
        }

        const rateConfig = getRateLimitConfig();
        const ip = context.ip || "unknown";
        const limited = await applyPersistentLimits([
            createRule(
                "email-change:ip",
                subjectHash("email-change:ip", ip),
                rateConfig.emailChange.ipMax,
                rateConfig.emailChange.ipWindowSeconds
            ),
            createRule(
                "email-change:user:day",
                subjectHash("email-change:user:day", userId),
                rateConfig.emailChange.userDailyMax,
                rateConfig.emailChange.userDailyWindowSeconds
            ),
            createRule(
                "email-change:target:day",
                subjectHash("email-change:target:day", newEmail),
                rateConfig.emailChange.targetDailyMax,
                rateConfig.emailChange.targetDailyWindowSeconds
            )
        ]);

        if (limited) {
            return limited;
        }

        const snapshot = await initializedb.withTransaction(async (db) => {
            const user = await db.get(
                `SELECT email, password
                   FROM users
                  WHERE user_id = ?
                    AND is_active = 1`,
                [userId]
            );

            const attempts = await db.get(
                `SELECT failed_count, window_started_at, locked_until
                   FROM email_change_password_attempts
                  WHERE user_id = ?`,
                [userId]
            );

            return { user, attempts };
        });

        if (!snapshot.user) {
            return {
                status: 401,
                body: { message: "Unauthorized" }
            };
        }

        const now = Date.now();

        if (
            snapshot.attempts &&
            snapshot.attempts.locked_until !== null &&
            snapshot.attempts.locked_until > now
        ) {
            return {
                status: 429,
                retryAfterSeconds: retryAfterSeconds(
                    snapshot.attempts.locked_until,
                    now
                ),
                body: { message: LOCKED_MESSAGE }
            };
        }

        if (snapshot.user.email.trim().toLowerCase() === newEmail) {
            return {
                status: 400,
                body: {
                    message: "The new email must differ from the current email."
                }
            };
        }

        const passwordMatches = await bcrypt.compare(
            currentPassword,
            snapshot.user.password
        );

        await runAfterPasswordCompareHook();

        return initializedb.withTransaction(async (db, { rollback }) => {
            const nowMs = Date.now();

            // Authoritative lock recheck: a request that passed the early
            // check may have spent time inside bcrypt while another request
            // established the lock. Locked requests change nothing.
            const attempts = await db.get(
                `SELECT failed_count, window_started_at, locked_until
                   FROM email_change_password_attempts
                  WHERE user_id = ?`,
                [userId]
            );

            if (
                attempts &&
                attempts.locked_until !== null &&
                attempts.locked_until > nowMs
            ) {
                return {
                    status: 429,
                    retryAfterSeconds: retryAfterSeconds(
                        attempts.locked_until,
                        nowMs
                    ),
                    body: { message: LOCKED_MESSAGE }
                };
            }

            const current = await db.get(
                `SELECT password FROM users WHERE user_id = ?`,
                [userId]
            );

            if (
                !current ||
                current.password !== snapshot.user.password
            ) {
                return {
                    status: 409,
                    body: { message: ACCOUNT_CHANGED_MESSAGE }
                };
            }

            if (!passwordMatches) {
                return recordPasswordFailure(db, {
                    userId,
                    attempts,
                    now: nowMs
                });
            }

            await db.run(
                `DELETE FROM email_change_password_attempts WHERE user_id = ?`,
                [userId]
            );

            const cooldownMs = config.otp.cooldownSeconds * 1000;
            const latest = await db.get(
                `SELECT created_at
                   FROM email_change_requests
                  WHERE user_id = ?
                  ORDER BY created_at DESC, change_id DESC
                  LIMIT 1`,
                [userId]
            );

            if (latest && nowMs - latest.created_at < cooldownMs) {
                return {
                    status: 429,
                    retryAfterSeconds: retryAfterSeconds(
                        latest.created_at + cooldownMs,
                        nowMs
                    ),
                    body: { message: RATE_LIMIT_MESSAGE }
                };
            }

            const hourAgo = nowMs - 60 * 60 * 1000;
            const userCount = await db.get(
                `SELECT COUNT(*) AS total, MIN(created_at) AS oldest
                   FROM email_change_requests
                  WHERE user_id = ?
                    AND created_at > ?`,
                [userId, hourAgo]
            );

            if (Number(userCount.total) >= config.otp.maxPerHour) {
                return {
                    status: 429,
                    retryAfterSeconds: retryAfterSeconds(
                        Number(userCount.oldest) + 60 * 60 * 1000,
                        nowMs
                    ),
                    body: { message: RATE_LIMIT_MESSAGE }
                };
            }

            const targetCount = await db.get(
                `SELECT COUNT(*) AS total, MIN(created_at) AS oldest
                   FROM email_change_requests
                  WHERE new_email = ?
                    AND created_at > ?`,
                [newEmail, hourAgo]
            );

            if (Number(targetCount.total) >= config.otp.maxPerHour) {
                return {
                    status: 429,
                    retryAfterSeconds: retryAfterSeconds(
                        Number(targetCount.oldest) + 60 * 60 * 1000,
                        nowMs
                    ),
                    body: { message: RATE_LIMIT_MESSAGE }
                };
            }

            const superseded = await db.all(
                `SELECT change_id
                   FROM email_change_requests
                  WHERE user_id = ?
                    AND status = 'PENDING'`,
                [userId]
            );

            await db.run(
                `UPDATE email_change_requests
                    SET status = 'INVALIDATED',
                        resolved_at = ?
                  WHERE user_id = ?
                    AND status = 'PENDING'`,
                [nowMs, userId]
            );

            await retirePendingOtpForChanges(
                db,
                superseded.map((row) => row.change_id),
                "superseded"
            );

            const nonce = crypto.randomBytes(16).toString("hex");
            const passwordFingerprint = fingerprintPassword(current.password);
            const taken = await db.get(
                `SELECT user_id
                   FROM users
                  WHERE lower(email) = ?
                    AND user_id <> ?`,
                [newEmail, userId]
            );

            if (taken) {
                const blocked = await db.run(
                    `INSERT INTO email_change_requests (
                        user_id,
                        request_nonce,
                        previous_email,
                        new_email,
                        otp_hash,
                        password_fingerprint,
                        status,
                        attempts,
                        created_at,
                        expires_at
                     ) VALUES (?, ?, ?, ?, NULL, ?, 'BLOCKED', 0, ?, ?)`,
                    [
                        userId,
                        nonce,
                        snapshot.user.email,
                        newEmail,
                        passwordFingerprint,
                        nowMs,
                        nowMs
                    ]
                );

                await maybeEnqueueBlockedNotice(db, {
                    newEmail,
                    relatedChangeId: blocked.lastID,
                    now: nowMs
                });

                return {
                    status: 200,
                    body: { message: GENERIC_REQUEST_MESSAGE }
                };
            }

            const otp = crypto
                .randomInt(0, 1000000)
                .toString()
                .padStart(6, "0");
            const otpHash = hashOtp(nonce, otp);
            const expiresAt = nowMs + config.otp.ttlSeconds * 1000;

            const inserted = await db.run(
                `INSERT INTO email_change_requests (
                    user_id,
                    request_nonce,
                    previous_email,
                    new_email,
                    otp_hash,
                    password_fingerprint,
                    status,
                    attempts,
                    created_at,
                    expires_at
                 ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)`,
                [
                    userId,
                    nonce,
                    snapshot.user.email,
                    newEmail,
                    otpHash,
                    passwordFingerprint,
                    nowMs,
                    expiresAt
                ]
            );

            const changeId = inserted.lastID;
            const message = emailService.buildOtpEmail({
                code: otp,
                ttlSeconds: config.otp.ttlSeconds
            });

            await enqueueEmail(db, {
                kind: "EMAIL_CHANGE_OTP",
                recipient: newEmail,
                subject: message.subject,
                text: message.text,
                dedupeKey: `otp:${changeId}`,
                relatedChangeId: changeId,
                now: nowMs
            });

            return {
                status: 200,
                body: { message: GENERIC_REQUEST_MESSAGE }
            };
        });
    });

const verifyEmailChange = async (userId, input = {}, context = {}) =>
    guard(async () => {
        const config = getEmailConfig();

        if (!config.featureEnabled) {
            return {
                status: 503,
                body: { message: "Email changes are currently unavailable." }
            };
        }

        const newEmail = normalizeEmail(input.new_email);
        const otp = typeof input.otp === "string" ? input.otp.trim() : "";

        if (!newEmail || !/^\d{6}$/.test(otp)) {
            return {
                status: 400,
                body: { message: GENERIC_INVALID_MESSAGE }
            };
        }

        // A persistent per-user cap stops OTP cycling: requesting a fresh code
        // does not restore the guess budget. The IP cap bounds a single host.
        const rateConfig = getRateLimitConfig();
        const ip = context.ip || "unknown";
        const limited = await applyPersistentLimits([
            createRule(
                "email-change:verify:user",
                subjectHash("email-change:verify:user", userId),
                rateConfig.emailChange.verifyUserMax,
                rateConfig.emailChange.verifyUserWindowSeconds
            ),
            createRule(
                "email-change:verify:ip",
                subjectHash("email-change:verify:ip", ip),
                rateConfig.emailChange.verifyIpMax,
                rateConfig.emailChange.verifyIpWindowSeconds
            )
        ]);

        if (limited) {
            return limited;
        }

        return initializedb.withTransaction(async (db, { rollback }) => {
            const now = Date.now();
            const request = await db.get(
                `SELECT change_id,
                        request_nonce,
                        previous_email,
                        otp_hash,
                        password_fingerprint,
                        attempts,
                        expires_at
                   FROM email_change_requests
                  WHERE user_id = ?
                    AND new_email = ?
                    AND status = 'PENDING'
                  ORDER BY change_id DESC
                  LIMIT 1`,
                [userId, newEmail]
            );

            if (!request) {
                return {
                    status: 400,
                    body: { message: GENERIC_INVALID_MESSAGE }
                };
            }

            if (now >= request.expires_at) {
                await db.run(
                    `UPDATE email_change_requests
                        SET status = 'EXPIRED',
                            resolved_at = ?
                      WHERE change_id = ?
                        AND status = 'PENDING'`,
                    [now, request.change_id]
                );

                return {
                    status: 400,
                    body: { message: GENERIC_INVALID_MESSAGE }
                };
            }

            if (request.attempts >= config.otp.maxAttempts) {
                await db.run(
                    `UPDATE email_change_requests
                        SET status = 'INVALIDATED',
                            resolved_at = ?
                      WHERE change_id = ?
                        AND status = 'PENDING'`,
                    [now, request.change_id]
                );

                return {
                    status: 429,
                    body: { message: GENERIC_INVALID_MESSAGE }
                };
            }

            const user = await db.get(
                `SELECT password FROM users WHERE user_id = ?`,
                [userId]
            );

            if (
                !user ||
                fingerprintPassword(user.password) !==
                    request.password_fingerprint
            ) {
                await db.run(
                    `UPDATE email_change_requests
                        SET status = 'INVALIDATED',
                            resolved_at = ?
                      WHERE change_id = ?
                        AND status = 'PENDING'`,
                    [now, request.change_id]
                );

                return {
                    status: 409,
                    body: { message: PASSWORD_CHANGED_MESSAGE }
                };
            }

            const submitted = hashOtp(request.request_nonce, otp);

            if (!safeCompareHex(submitted, request.otp_hash)) {
                const nextAttempts = request.attempts + 1;

                if (nextAttempts >= config.otp.maxAttempts) {
                    await db.run(
                        `UPDATE email_change_requests
                            SET status = 'INVALIDATED',
                                resolved_at = ?,
                                attempts = ?
                          WHERE change_id = ?
                            AND status = 'PENDING'`,
                        [now, nextAttempts, request.change_id]
                    );

                    return {
                        status: 429,
                        body: { message: GENERIC_INVALID_MESSAGE }
                    };
                }

                await db.run(
                    `UPDATE email_change_requests
                        SET attempts = ?
                      WHERE change_id = ?
                        AND status = 'PENDING'`,
                    [nextAttempts, request.change_id]
                );

                return {
                    status: 400,
                    body: { message: GENERIC_INVALID_MESSAGE }
                };
            }

            const conflict = await db.get(
                `SELECT user_id
                   FROM users
                  WHERE lower(email) = ?
                    AND user_id <> ?`,
                [newEmail, userId]
            );

            if (conflict) {
                await db.run(
                    `UPDATE email_change_requests
                        SET status = 'INVALIDATED',
                            resolved_at = ?
                      WHERE change_id = ?
                        AND status = 'PENDING'`,
                    [now, request.change_id]
                );

                return {
                    status: 400,
                    body: { message: GENERIC_INVALID_MESSAGE }
                };
            }

            const updated = await db.run(
                `UPDATE users
                    SET email = ?
                  WHERE user_id = ?
                    AND lower(email) = ?`,
                [
                    newEmail,
                    userId,
                    request.previous_email.trim().toLowerCase()
                ]
            );

            if (updated.changes !== 1) {
                await rollback();

                return {
                    status: 409,
                    body: { message: CONFLICT_RETRY_MESSAGE }
                };
            }

            const consumed = await db.run(
                `UPDATE email_change_requests
                    SET status = 'CONSUMED',
                        resolved_at = ?
                  WHERE change_id = ?
                    AND status = 'PENDING'`,
                [now, request.change_id]
            );

            if (consumed.changes !== 1) {
                await rollback();

                return {
                    status: 409,
                    body: { message: CONFLICT_RETRY_MESSAGE }
                };
            }

            await retirePendingOtpForChanges(
                db,
                [request.change_id],
                "consumed"
            );

            const notice = emailService.buildCompletedNoticeEmail();

            await enqueueEmail(db, {
                kind: "EMAIL_CHANGE_COMPLETED_NOTICE",
                recipient: request.previous_email.trim().toLowerCase(),
                subject: notice.subject,
                text: notice.text,
                dedupeKey: `completed:${request.change_id}`,
                relatedChangeId: request.change_id,
                now
            });

            return {
                status: 200,
                body: { email: newEmail }
            };
        });
    });

// Invalidate every PENDING request for a customer from inside an existing
// transaction (the caller owns the transaction and commits it). Queued
// verification codes are retired together with the request they belong to;
// completed and blocked notices are never touched.
const invalidatePendingEmailChanges = async (db, userId, reason) => {
    const now = Date.now();
    const pending = await db.all(
        `SELECT change_id
           FROM email_change_requests
          WHERE user_id = ?
            AND status = 'PENDING'`,
        [userId]
    );

    if (pending.length === 0) {
        return 0;
    }

    await db.run(
        `UPDATE email_change_requests
            SET status = 'INVALIDATED',
                resolved_at = ?
          WHERE user_id = ?
            AND status = 'PENDING'`,
        [now, userId]
    );

    await retirePendingOtpForChanges(
        db,
        pending.map((row) => row.change_id),
        reason
    );

    return pending.length;
};

const cancelEmailChange = async (userId) =>
    guard(async () => {
        await initializedb.withTransaction(async (db) => {
            const now = Date.now();
            const pending = await db.all(
                `SELECT change_id
                   FROM email_change_requests
                  WHERE user_id = ?
                    AND status = 'PENDING'`,
                [userId]
            );

            await db.run(
                `UPDATE email_change_requests
                    SET status = 'INVALIDATED',
                        resolved_at = ?
                  WHERE user_id = ?
                    AND status = 'PENDING'`,
                [now, userId]
            );

            if (pending.length > 0) {
                await retirePendingOtpForChanges(
                    db,
                    pending.map((row) => row.change_id),
                    "cancelled"
                );
            }
        });

        return {
            status: 200,
            body: { message: "Email change cancelled." }
        };
    });

module.exports = {
    requestEmailChange,
    verifyEmailChange,
    cancelEmailChange,
    invalidatePendingEmailChanges,
    _testHooks,
    GENERIC_REQUEST_MESSAGE,
    GENERIC_INVALID_MESSAGE,
    LOCKED_MESSAGE,
    RATE_LIMIT_MESSAGE
};
