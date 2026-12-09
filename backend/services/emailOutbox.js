const emailService = require("./emailService");
const { getEmailConfig } = require("./emailConfig");

const initializedb = require("../database/database");

const enqueueEmail = async (
    db,
    {
        kind,
        recipient,
        subject,
        text,
        dedupeKey,
        relatedChangeId = null,
        now = Date.now()
    }
) => {
    const config = getEmailConfig();
    const { ciphertext, iv, authTag } = emailService.encryptBody(text);

    const result = await db.run(
        `INSERT INTO email_outbox (
            kind,
            recipient,
            dedupe_key,
            subject,
            body_ciphertext,
            body_iv,
            body_auth_tag,
            status,
            attempts,
            max_attempts,
            next_attempt_at,
            created_at,
            related_change_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?)
         ON CONFLICT(dedupe_key) DO NOTHING`,
        [
            kind,
            recipient,
            dedupeKey,
            subject,
            ciphertext,
            iv,
            authTag,
            config.outbox.maxAttempts,
            now,
            now,
            relatedChangeId
        ]
    );

    return result.changes > 0;
};

const markTerminal = async (db, outboxId, reason) => {
    await db.run(
        `UPDATE email_outbox
            SET status = 'FAILED',
                last_error = ?,
                lease_expires_at = NULL,
                body_ciphertext = NULL,
                body_iv = NULL,
                body_auth_tag = NULL
          WHERE outbox_id = ?
            AND status IN ('PENDING', 'SENDING')`,
        [reason, outboxId]
    );
};

// Retire queued verification emails when their request is superseded,
// consumed or cancelled. In-flight SENDING rows are deliberately left alone:
// an SMTP delivery that has already started cannot be unsent.
const retirePendingOtpForChanges = async (db, changeIds, reason) => {
    if (!changeIds || changeIds.length === 0) {
        return 0;
    }

    const placeholders = changeIds.map(() => "?").join(",");
    const result = await db.run(
        `UPDATE email_outbox
            SET status = 'FAILED',
                last_error = ?,
                lease_expires_at = NULL,
                body_ciphertext = NULL,
                body_iv = NULL,
                body_auth_tag = NULL
          WHERE status = 'PENDING'
            AND kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id IN (${placeholders})`,
        [reason, ...changeIds]
    );

    return result.changes;
};

const claimRows = async (limit) => {
    const config = getEmailConfig();

    return initializedb.withTransaction(async (db) => {
        const now = Date.now();
        const leaseUntil = now + config.outbox.leaseMs;

        // Rows that have already consumed every attempt can never be sent
        // again; retire them before selecting candidates.
        await db.run(
            `UPDATE email_outbox
                SET status = 'FAILED',
                    last_error = 'attempts_exhausted',
                    lease_expires_at = NULL,
                    body_ciphertext = NULL,
                    body_iv = NULL,
                    body_auth_tag = NULL
              WHERE attempts >= max_attempts
                AND (
                    status = 'PENDING'
                    OR (
                        status = 'SENDING'
                        AND lease_expires_at IS NOT NULL
                        AND lease_expires_at <= ?
                    )
                )`,
            [now]
        );

        const candidates = await db.all(
            `SELECT outbox_id
               FROM email_outbox
              WHERE attempts < max_attempts
                AND (
                    (status = 'PENDING' AND next_attempt_at <= ?)
                    OR (
                        status = 'SENDING'
                        AND lease_expires_at IS NOT NULL
                        AND lease_expires_at <= ?
                    )
                )
              ORDER BY outbox_id
              LIMIT ?`,
            [now, now, limit]
        );

        const claimed = [];

        for (const candidate of candidates) {
            const result = await db.run(
                `UPDATE email_outbox
                    SET status = 'SENDING',
                        attempts = attempts + 1,
                        lease_expires_at = ?,
                        last_attempt_at = ?
                  WHERE outbox_id = ?
                    AND (
                        status = 'PENDING'
                        OR (
                            status = 'SENDING'
                            AND lease_expires_at IS NOT NULL
                            AND lease_expires_at <= ?
                        )
                    )`,
                [leaseUntil, now, candidate.outbox_id, now]
            );

            if (result.changes === 1) {
                claimed.push(candidate.outbox_id);
            }
        }

        if (claimed.length === 0) {
            return [];
        }

        const placeholders = claimed.map(() => "?").join(",");

        return db.all(
            `SELECT *
               FROM email_outbox
              WHERE outbox_id IN (${placeholders})
              ORDER BY outbox_id`,
            claimed
        );
    });
};

const checkPrecondition = async (db, row) => {
    if (!row.related_change_id) {
        return "request_missing";
    }

    const request = await db.get(
        `SELECT status, expires_at
           FROM email_change_requests
          WHERE change_id = ?`,
        [row.related_change_id]
    );

    if (!request) {
        return "request_missing";
    }

    if (row.kind === "EMAIL_CHANGE_OTP") {
        if (request.status !== "PENDING") {
            return "request_not_pending";
        }

        if (Date.now() >= request.expires_at) {
            return "request_expired";
        }

        return null;
    }

    if (row.kind === "EMAIL_CHANGE_BLOCKED_NOTICE") {
        return request.status === "BLOCKED" ? null : "request_not_pending";
    }

    if (row.kind === "EMAIL_CHANGE_COMPLETED_NOTICE") {
        return request.status === "CONSUMED" ? null : "request_not_pending";
    }

    return "unknown_kind";
};

const handleDeliveryFailure = async (db, row) => {
    const config = getEmailConfig();

    if (row.attempts >= row.max_attempts) {
        await markTerminal(db, row.outbox_id, "smtp_failed");
        return;
    }

    const delayMs = Math.min(
        config.retry.baseMs * 2 ** Math.max(0, row.attempts - 1),
        config.retry.capMs
    );

    await db.run(
        `UPDATE email_outbox
            SET status = 'PENDING',
                next_attempt_at = ?,
                lease_expires_at = NULL,
                last_error = 'smtp_failed'
          WHERE outbox_id = ?
            AND status = 'SENDING'`,
        [Date.now() + delayMs, row.outbox_id]
    );
};

const deliverRow = async (row, { transport }) => {
    const config = getEmailConfig();
    const db = await initializedb();

    if (!row.body_ciphertext || !row.body_iv || !row.body_auth_tag) {
        await markTerminal(db, row.outbox_id, "body_missing");
        return { status: "failed", reason: "body_missing" };
    }

    let text;

    try {
        text = emailService.decryptBody({
            ciphertext: row.body_ciphertext,
            iv: row.body_iv,
            authTag: row.body_auth_tag
        });
    } catch {
        await markTerminal(db, row.outbox_id, "decrypt_failed");
        return { status: "failed", reason: "decrypt_failed" };
    }

    // Authoritative pre-send check: the request may have been consumed,
    // invalidated or expired while this message was queued.
    const precondition = await checkPrecondition(db, row);

    if (precondition) {
        if (precondition === "request_expired") {
            const now = Date.now();
            await db.run(
                `UPDATE email_change_requests
                    SET status = 'EXPIRED',
                        resolved_at = ?
                  WHERE change_id = ?
                    AND status = 'PENDING'
                    AND expires_at <= ?`,
                [now, row.related_change_id, now]
            );
        }

        await markTerminal(db, row.outbox_id, precondition);
        return { status: "failed", reason: precondition };
    }

    try {
        const info = await transport.sendMail({
            from: emailService.formatFrom(config),
            to: row.recipient,
            subject: row.subject,
            text
        });

        if (
            process.env.NODE_ENV === "test" &&
            process.env.HOMI_OUTBOX_TEST_CRASH_AFTER_SEND === "1"
        ) {
            const crash = new Error(
                "simulated crash after the transport accepted the message"
            );
            crash.code = "TEST_CRASH_AFTER_SEND";
            throw crash;
        }

        await db.run(
            `UPDATE email_outbox
                SET status = 'SENT',
                    sent_at = ?,
                    lease_expires_at = NULL,
                    provider_message_id = ?,
                    last_error = NULL,
                    body_ciphertext = NULL,
                    body_iv = NULL,
                    body_auth_tag = NULL
              WHERE outbox_id = ?
                AND status = 'SENDING'`,
            [
                Date.now(),
                info && info.messageId ? String(info.messageId) : null,
                row.outbox_id
            ]
        );

        return { status: "sent" };
    } catch (error) {
        if (error && error.code === "TEST_CRASH_AFTER_SEND") {
            throw error;
        }

        await handleDeliveryFailure(db, row);
        return { status: "retry" };
    }
};

const drainOutboxOnce = async ({ transport, limit = 10 } = {}) => {
    const activeTransport = transport || emailService.getTransport();
    let processed = 0;

    while (processed < limit) {
        const rows = await claimRows(1);

        if (rows.length === 0) {
            break;
        }

        await deliverRow(rows[0], { transport: activeTransport });
        processed += 1;
    }

    return processed;
};

const waitWithTimeout = (promises, timeoutMs) =>
    new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(true);
            }
        }, timeoutMs);

        Promise.allSettled(promises).then(() => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(false);
            }
        });
    });

const startEmailOutboxDispatcher = ({ transport, intervalMs } = {}) => {
    const config = getEmailConfig();
    const activeTransport = transport || emailService.getTransport();
    const pollMs = intervalMs ?? config.outbox.pollMs;
    const shutdownMs = config.outbox.shutdownTimeoutMs;

    let stopping = false;
    let stopped = false;
    let timer = null;
    let currentTick = null;
    let stopPromise = null;

    const inFlight = new Map();

    const runTick = () => {
        if (stopping) {
            return Promise.resolve();
        }

        if (currentTick) {
            return currentTick;
        }

        currentTick = (async () => {
            const rows = await claimRows(config.outbox.concurrency);

            await Promise.all(
                rows.map((row) => {
                    const promise = deliverRow(row, {
                        transport: activeTransport
                    })
                        .catch((error) => {
                            if (
                                error &&
                                error.code === "TEST_CRASH_AFTER_SEND"
                            ) {
                                throw error;
                            }

                            console.error(
                                "Email outbox delivery error:",
                                (error && error.message) || error
                            );
                        })
                        .finally(() => {
                            inFlight.delete(row.outbox_id);
                        });

                    inFlight.set(row.outbox_id, promise);

                    return promise;
                })
            );
        })().finally(() => {
            currentTick = null;
        });

        return currentTick;
    };

    const tick = () => {
        runTick().catch((error) => {
            if (error && error.code === "TEST_CRASH_AFTER_SEND") {
                return;
            }

            console.error(
                "Email outbox dispatcher error:",
                (error && error.message) || error
            );
        });
    };

    tick();

    timer = setInterval(tick, pollMs);
    if (typeof timer.unref === "function") {
        timer.unref();
    }

    const stop = async () => {
        if (stopped) {
            return;
        }

        if (stopPromise) {
            return stopPromise;
        }

        stopPromise = (async () => {
            stopping = true;

            if (timer) {
                clearInterval(timer);
                timer = null;
            }

            const targets = [];

            if (currentTick) {
                targets.push(currentTick.catch(() => {}));
            }

            for (const promise of inFlight.values()) {
                targets.push(promise.catch(() => {}));
            }

            if (targets.length > 0) {
                const timedOut = await waitWithTimeout(targets, shutdownMs);

                if (timedOut && inFlight.size > 0) {
                    const ids = [...inFlight.keys()];
                    const placeholders = ids.map(() => "?").join(",");
                    const db = await initializedb();

                    await db.run(
                        `UPDATE email_outbox
                            SET lease_expires_at = ?
                          WHERE status = 'SENDING'
                            AND outbox_id IN (${placeholders})`,
                        [Date.now() - 1, ...ids]
                    );
                }
            }

            stopped = true;
        })();

        return stopPromise;
    };

    return { stop };
};

module.exports = {
    enqueueEmail,
    retirePendingOtpForChanges,
    claimRows,
    drainOutboxOnce,
    startEmailOutboxDispatcher
};
