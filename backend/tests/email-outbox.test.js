const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-email-outbox-${process.pid}-`)
);
const CAPTURE_FILE = path.join(TEST_DIR, "captured-emails.ndjson");

process.env.DATABASE_PATH = path.join(TEST_DIR, "database.db");
process.env.NODE_ENV = "test";
process.env.OTP_SECRET = "outbox-otp-secret-".repeat(3);
process.env.JWT_SECRET = "outbox-jwt-secret-".repeat(3);
process.env.EMAIL_USER = "homi@example.test";
process.env.EMAIL_PASS = "email-password";
process.env.HOMI_SCENARIO_TEMP_ROOT = TEST_DIR;
process.env.HOMI_EMAIL_TRANSPORT = "capture";
process.env.HOMI_EMAIL_CAPTURE_FILE = CAPTURE_FILE;
process.env.EMAIL_OUTBOX_SHUTDOWN_TIMEOUT_MS = "1000";

const initializedb = require("../database/database");
const emailService = require("../services/emailService");
const {
    enqueueEmail,
    retirePendingOtpForChanges,
    claimRows,
    drainOutboxOnce,
    startEmailOutboxDispatcher
} = require("../services/emailOutbox");

let db = null;
let userSequence = 0;
const OTP_CODE = "246810";

after(async () => {
    try {
        if (db) {
            await db.close();
        }
    } finally {
        fs.rmSync(TEST_DIR, { recursive: true, force: true });
    }
});

const getDb = async () => {
    if (!db) {
        db = await initializedb();
    }
    return db;
};

const createUser = async () => {
    const handle = await getDb();
    userSequence += 1;
    const suffix = `${process.pid}_${userSequence}_${crypto
        .randomBytes(4)
        .toString("hex")}`;
    const result = await handle.run(
        `INSERT INTO users (name, user_name, password, email, phone)
         VALUES (?, ?, ?, ?, ?)`,
        [
            `Outbox User ${suffix}`,
            `outbox_${suffix}`,
            "not-a-real-hash",
            `outbox_${suffix}@example.test`,
            String(9000000000 + userSequence)
        ]
    );
    return result.lastID;
};

const createRequest = async ({ userId, status = "PENDING", expiresAt }) => {
    const handle = await getDb();
    const nonce = crypto.randomBytes(16).toString("hex");
    const result = await handle.run(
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
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [
            userId,
            nonce,
            `old_${nonce}@example.test`,
            `new_${nonce}@example.test`,
            status === "BLOCKED" ? null : crypto.randomBytes(16).toString("hex"),
            crypto.createHash("sha256").update(nonce).digest("hex"),
            status,
            Date.now(),
            expiresAt ?? Date.now() + 600000
        ]
    );
    return result.lastID;
};

const enqueueOtp = async (changeId) => {
    const handle = await getDb();
    const message = emailService.buildOtpEmail({
        code: OTP_CODE,
        ttlSeconds: 600
    });

    await enqueueEmail(handle, {
        kind: "EMAIL_CHANGE_OTP",
        recipient: `otp_target_${changeId}@example.test`,
        subject: message.subject,
        text: message.text,
        dedupeKey: `otp:${changeId}`,
        relatedChangeId: changeId,
        now: Date.now()
    });
};

const makeTransport = (mode = "ok") => {
    const sent = [];
    return {
        sent,
        sendMail: async (message) => {
            sent.push(message);
            if (mode === "throw") {
                throw new Error("SMTP unavailable");
            }
            if (mode === "hang") {
                return new Promise(() => {});
            }
            return { messageId: `test-${crypto.randomUUID()}` };
        }
    };
};

const readCaptured = () => {
    if (!fs.existsSync(CAPTURE_FILE)) {
        return [];
    }
    return fs
        .readFileSync(CAPTURE_FILE, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
};

const resetCapture = () => fs.rmSync(CAPTURE_FILE, { force: true });

test("A1 - crash after SMTP acceptance redelivers the identical code", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    resetCapture();

    process.env.HOMI_OUTBOX_TEST_CRASH_AFTER_SEND = "1";
    await assert.rejects(
        () => drainOutboxOnce({ transport: emailService.getTransport() }),
        /simulated crash/
    );
    delete process.env.HOMI_OUTBOX_TEST_CRASH_AFTER_SEND;

    const afterCrash = await handle.get(
        "SELECT status, attempts FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(afterCrash.status, "SENDING");
    assert.equal(afterCrash.attempts, 1);

    await handle.run(
        "UPDATE email_outbox SET lease_expires_at = 0 WHERE related_change_id = ?",
        [changeId]
    );

    await drainOutboxOnce({ transport: emailService.getTransport() });

    const delivered = readCaptured();
    assert.equal(delivered.length, 2);
    assert.equal(
        delivered[0].text.includes(OTP_CODE),
        true,
        "first delivery should carry the OTP"
    );
    assert.equal(delivered[0].text, delivered[1].text);
    assert.ok(delivered.length >= 2, "at-least-once, never exactly-once");
});

test("A2 - ambiguous SMTP failure retries and may duplicate", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    const flaky = makeTransport("throw");
    await drainOutboxOnce({ transport: flaky });
    assert.equal(flaky.sent.length, 1);

    const retryState = await handle.get(
        "SELECT status, attempts FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(retryState.status, "PENDING");
    assert.equal(retryState.attempts, 1);

    await handle.run(
        "UPDATE email_outbox SET next_attempt_at = 0 WHERE related_change_id = ?",
        [changeId]
    );

    const healthy = makeTransport("ok");
    await drainOutboxOnce({ transport: healthy });

    assert.equal(healthy.sent.length, 1);
    assert.equal(healthy.sent[0].text, flaky.sent[0].text);

    const finalState = await handle.get(
        "SELECT status FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(finalState.status, "SENT");
});

test("A3 - retries stop at the configured attempt bound", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    const failing = makeTransport("throw");

    for (let attempt = 0; attempt < 3; attempt += 1) {
        await drainOutboxOnce({ transport: failing });
        await handle.run(
            "UPDATE email_outbox SET next_attempt_at = 0 WHERE related_change_id = ?",
            [changeId]
        );
    }

    const row = await handle.get(
        "SELECT status, attempts, last_error FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(failing.sent.length, 3);
    assert.equal(row.attempts, 3);
    assert.equal(row.status, "FAILED");
});

test("A4 - a row is claimed by a single claimer", async () => {
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    const [first, second] = await Promise.all([claimRows(1), claimRows(1)]);
    assert.equal(first.length + second.length, 1);
});

test("A5 - successful delivery nulls the encrypted body and records a message id", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    resetCapture();
    const transport = makeTransport("ok");
    await drainOutboxOnce({ transport });

    const row = await handle.get(
        "SELECT * FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "SENT");
    assert.equal(row.body_ciphertext, null);
    assert.equal(row.body_iv, null);
    assert.equal(row.body_auth_tag, null);
    assert.ok(row.provider_message_id);
    assert.equal(JSON.stringify(row).includes(OTP_CODE), false);
});

test("A6 - a retry is dropped once the code was already verified", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    await handle.run(
        "UPDATE email_change_requests SET status = 'CONSUMED' WHERE change_id = ?",
        [changeId]
    );

    const transport = makeTransport("ok");
    await drainOutboxOnce({ transport });

    assert.equal(transport.sent.length, 0);
    const row = await handle.get(
        "SELECT status, last_error, body_ciphertext FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "FAILED");
    assert.equal(row.last_error, "request_not_pending");
    assert.equal(row.body_ciphertext, null);
});

test("A7 - a retry is dropped once a resend invalidated the request", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    await handle.run(
        "UPDATE email_change_requests SET status = 'INVALIDATED' WHERE change_id = ?",
        [changeId]
    );

    const transport = makeTransport("ok");
    await drainOutboxOnce({ transport });

    assert.equal(transport.sent.length, 0);
    const row = await handle.get(
        "SELECT status, last_error FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "FAILED");
    assert.equal(row.last_error, "request_not_pending");
});

test("B9 - an expired request is never delivered and is marked EXPIRED", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({
        userId,
        expiresAt: Date.now() - 1000
    });
    await enqueueOtp(changeId);

    const transport = makeTransport("ok");
    await drainOutboxOnce({ transport });

    assert.equal(transport.sent.length, 0);

    const request = await handle.get(
        "SELECT status FROM email_change_requests WHERE change_id = ?",
        [changeId]
    );
    assert.equal(request.status, "EXPIRED");

    const row = await handle.get(
        "SELECT status, last_error, body_ciphertext FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "FAILED");
    assert.equal(row.last_error, "request_expired");
    assert.equal(row.body_ciphertext, null);
});

test("B11 - a message without a related request is never delivered", async () => {
    const handle = await getDb();
    const message = emailService.buildOtpEmail({
        code: OTP_CODE,
        ttlSeconds: 600
    });

    await enqueueEmail(handle, {
        kind: "EMAIL_CHANGE_OTP",
        recipient: "orphan@example.test",
        subject: message.subject,
        text: message.text,
        dedupeKey: `orphan:${crypto.randomUUID()}`,
        relatedChangeId: null
    });

    const transport = makeTransport("ok");
    await drainOutboxOnce({ transport });

    assert.equal(transport.sent.length, 0);
    const row = await handle.get(
        "SELECT status, last_error FROM email_outbox WHERE recipient = ?",
        ["orphan@example.test"]
    );
    assert.equal(row.status, "FAILED");
    assert.equal(row.last_error, "request_missing");
});

test("C13 - stop drains an in-flight send and the row survives a reconnect", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    const slow = {
        sent: [],
        sendMail: async (message) => {
            await new Promise((resolve) => setTimeout(resolve, 150));
            slow.sent.push(message);
            return { messageId: "slow-message" };
        }
    };

    const dispatcher = startEmailOutboxDispatcher({
        transport: slow,
        intervalMs: 60000
    });

    await dispatcher.stop();
    assert.equal(slow.sent.length, 1);

    let row = await handle.get(
        "SELECT status FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "SENT");

    await handle.close();
    db = await initializedb();
    row = await db.get(
        "SELECT status FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "SENT");
});

test("C14 - a hung send is bounded by the shutdown timeout and reclaimed", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    const hung = makeTransport("hang");
    const dispatcher = startEmailOutboxDispatcher({
        transport: hung,
        intervalMs: 60000
    });

    const startedAt = Date.now();
    await dispatcher.stop();
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed >= 1000, "should wait for the shutdown window");
    assert.ok(elapsed < 5000, "should not hang indefinitely");

    const claimed = await handle.get(
        "SELECT status, attempts, lease_expires_at FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(claimed.status, "SENDING");
    assert.equal(claimed.attempts, 1);
    assert.ok(claimed.lease_expires_at <= Date.now());

    const healthy = makeTransport("ok");
    await drainOutboxOnce({ transport: healthy });
    assert.equal(healthy.sent.length, 1);

    const row = await handle.get(
        "SELECT status FROM email_outbox WHERE related_change_id = ?",
        [changeId]
    );
    assert.equal(row.status, "SENT");
});

test("C15 - stop is idempotent and idle-safe", async () => {
    const dispatcher = startEmailOutboxDispatcher({
        transport: makeTransport("ok"),
        intervalMs: 60000
    });

    await dispatcher.stop();
    await dispatcher.stop();
});

test("D1 - retiring a pending OTP clears only OTP rows for the change", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    const notice = emailService.buildBlockedNoticeEmail();
    await enqueueEmail(handle, {
        kind: "EMAIL_CHANGE_BLOCKED_NOTICE",
        recipient: `notice_target_${changeId}@example.test`,
        subject: notice.subject,
        text: notice.text,
        dedupeKey: `notice:${changeId}`,
        relatedChangeId: changeId
    });

    const changed = await retirePendingOtpForChanges(
        handle,
        [changeId],
        "test_reason"
    );
    assert.equal(changed, 1);

    const otp = await handle.get(
        `SELECT status, last_error, body_ciphertext
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id = ?`,
        [changeId]
    );
    assert.equal(otp.status, "FAILED");
    assert.equal(otp.last_error, "test_reason");
    assert.equal(otp.body_ciphertext, null);

    const kept = await handle.get(
        `SELECT status FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_BLOCKED_NOTICE'
            AND related_change_id = ?`,
        [changeId]
    );
    assert.equal(kept.status, "PENDING");
});

test("D2 - retiring does not touch an in-flight SENDING OTP row", async () => {
    const handle = await getDb();
    const userId = await createUser();
    const changeId = await createRequest({ userId });
    await enqueueOtp(changeId);

    await handle.run(
        `UPDATE email_outbox
            SET status = 'SENDING',
                attempts = attempts + 1,
                lease_expires_at = ?
          WHERE kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id = ?`,
        [Date.now() + 60000, changeId]
    );

    const changed = await retirePendingOtpForChanges(
        handle,
        [changeId],
        "test_reason"
    );
    assert.equal(changed, 0);

    const row = await handle.get(
        `SELECT status, last_error, body_ciphertext
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id = ?`,
        [changeId]
    );
    assert.equal(row.status, "SENDING");
    assert.equal(row.last_error, null);
    assert.ok(row.body_ciphertext);

    await handle.run(
        `UPDATE email_outbox
            SET status = 'FAILED',
                lease_expires_at = NULL
          WHERE kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id = ?`,
        [changeId]
    );
});
