const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const bcrypt = require("bcrypt");

const assertSafeDatabasePath = require("./database-path-safety");

const backendRoot = path.resolve(__dirname, "..", "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const databasePath = process.env.DATABASE_PATH;
const scenarioRoot = process.env.HOMI_SCENARIO_TEMP_ROOT;
const captureFile = process.env.HOMI_EMAIL_CAPTURE_FILE;

if (
    !databasePath ||
    !scenarioRoot ||
    !process.env.JWT_SECRET ||
    !process.env.OTP_SECRET ||
    !captureFile
) {
    throw new Error("Isolated email-change scenario environment is incomplete");
}

assertSafeDatabasePath(databasePath, scenarioRoot, realDatabasePath);

const initializedb = require("../../database/database");
const app = require("../../app");
const emailService = require("../../services/emailService");
const { drainOutboxOnce, enqueueEmail } = require("../../services/emailOutbox");
const emailChangeService = require("../../services/emailChangeService");

const PASSWORD = "HomiTestPassword123";
const WRONG_PASSWORD = "WrongPassword123";

let db;
let server;
let baseUrl;
let sequence = 0;

const request = async (urlPath, options = {}) => {
    const headers = { ...(options.headers || {}) };

    if (options.token) {
        headers.authorization = `Bearer ${options.token}`;
    }
    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const response = await fetch(`${baseUrl}${urlPath}`, {
        method: options.method || "GET",
        headers,
        body: options.body === undefined
            ? undefined
            : JSON.stringify(options.body)
    });
    const text = await response.text();
    let body = text;

    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        // Keep plain-text responses as text.
    }

    return { status: response.status, body, headers: response.headers };
};

const expectStatus = (response, status) => {
    assert.equal(
        response.status,
        status,
        `Expected HTTP ${status}, received ${response.status}: ${JSON.stringify(response.body)}`
    );
    return response.body;
};

const readEmails = () => {
    if (!fs.existsSync(captureFile)) {
        return [];
    }
    return fs
        .readFileSync(captureFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
};

const resetEmails = () => fs.rmSync(captureFile, { force: true });

const deliverQueuedEmails = async () => {
    await drainOutboxOnce({ transport: emailService.getTransport() });
};

const extractOtp = (text) => {
    const match = /code is (\d{6})/.exec(text);
    return match ? match[1] : null;
};

const latestOtpFor = (recipient) => {
    const emails = readEmails().filter((email) => email.to === recipient);
    assert.ok(emails.length > 0, `expected a captured email for ${recipient}`);
    const code = extractOtp(emails[emails.length - 1].text);
    assert.ok(code, "expected a six digit OTP in the captured email");
    return code;
};

const createAccount = async (label = "email") => {
    sequence += 1;
    const suffix = `${process.pid}_${sequence}_${crypto
        .randomBytes(3)
        .toString("hex")}`;
    const username = `${label}_${suffix}`;
    const email = `${username}@example.test`;

    expectStatus(
        await request("/users/register", {
            method: "POST",
            body: {
                name: `${label} user`,
                user_name: username,
                email,
                password: PASSWORD,
                phone: String(9000000000 + sequence)
            }
        }),
        201
    );

    const user = await db.get(
        "SELECT user_id, email, password FROM users WHERE user_name = ?",
        [username]
    );
    assert.ok(user, "fixture user should exist");
    await db.run(
        "UPDATE users SET email_verified = 1 WHERE user_id = ?",
        [user.user_id]
    );

    const login = expectStatus(
        await request("/users/login", {
            method: "POST",
            body: { user_name: username, password: PASSWORD }
        }),
        200
    );

    return {
        id: user.user_id,
        email: user.email,
        passwordHash: user.password,
        username,
        token: login.token
    };
};

const createGate = (target) => {
    let waiting = 0;
    let releaseResolve;
    let enteredResolve;
    const released = new Promise((resolve) => {
        releaseResolve = resolve;
    });
    const entered = new Promise((resolve) => {
        enteredResolve = resolve;
    });

    return {
        async hook() {
            waiting += 1;
            if (waiting >= target) {
                enteredResolve();
            }
            await released;
        },
        entered,
        release: () => releaseResolve(),
        waitingCount: () => waiting
    };
};

const seedLock = async (userId, lockedUntil) => {
    const now = Date.now();
    await db.run(
        `INSERT INTO email_change_password_attempts (
            user_id, failed_count, window_started_at, locked_until, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            failed_count = excluded.failed_count,
            window_started_at = excluded.window_started_at,
            locked_until = excluded.locked_until,
            updated_at = excluded.updated_at`,
        [userId, 5, now, lockedUntil, now]
    );
};

const readAttempts = (userId) =>
    db.get(
        `SELECT failed_count, window_started_at, locked_until
           FROM email_change_password_attempts
          WHERE user_id = ?`,
        [userId]
    );

const latestRequest = (userId) =>
    db.get(
        `SELECT change_id, status, previous_email, new_email
           FROM email_change_requests
          WHERE user_id = ?
          ORDER BY change_id DESC
          LIMIT 1`,
        [userId]
    );

const outboxRowForChange = (changeId) =>
    db.get(
        `SELECT outbox_id, status, last_error, body_ciphertext
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id = ?`,
        [changeId]
    );

const fingerprintPassword = (passwordHash) =>
    crypto.createHash("sha256").update(passwordHash, "utf8").digest("hex");

// Seed the one-time record the reset route expects, using the same keyed
// hash format that forgotPassword produces. This keeps the reset flow on the
// real HTTP route without opening an SMTP connection.
const seedPasswordReset = async (userId, otp) => {
    const now = Date.now();
    const otpHash = crypto
        .createHmac("sha256", process.env.OTP_SECRET)
        .update(otp)
        .digest("hex");

    await db.run(
        `INSERT INTO password_resets
            (user_id, otp_hash, expires_at, attempts, created_at)
         VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            otp_hash = excluded.otp_hash,
            expires_at = excluded.expires_at,
            attempts = 0,
            created_at = excluded.created_at`,
        [userId, otpHash, now + 10 * 60 * 1000, now]
    );
};

const seedConsumedChangeWithNotice = async (user, label) => {
    const now = Date.now();
    const nonce = crypto.randomBytes(16).toString("hex");
    const inserted = await db.run(
        `INSERT INTO email_change_requests (
            user_id, request_nonce, previous_email, new_email, otp_hash,
            password_fingerprint, status, attempts, created_at, expires_at,
            resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'CONSUMED', 0, ?, ?, ?)`,
        [
            user.id,
            nonce,
            user.email,
            uniqueTarget(label),
            crypto.randomBytes(16).toString("hex"),
            fingerprintPassword(user.passwordHash),
            now,
            now,
            now
        ]
    );

    const changeId = inserted.lastID;
    const notice = emailService.buildCompletedNoticeEmail();

    await enqueueEmail(db, {
        kind: "EMAIL_CHANGE_COMPLETED_NOTICE",
        recipient: user.email,
        subject: notice.subject,
        text: notice.text,
        dedupeKey: `completed:${changeId}`,
        relatedChangeId: changeId,
        now
    });

    return changeId;
};

// A transport that records the message, signals when the send has started,
// and then waits for an explicit release. This makes the in-flight window
// deterministic without relying on timers.
const createGatedTransport = () => {
    const sent = [];
    let enteredResolve;
    let releaseResolve;
    let gateUsed = false;

    const entered = new Promise((resolve) => {
        enteredResolve = resolve;
    });
    const released = new Promise((resolve) => {
        releaseResolve = resolve;
    });

    return {
        sent,
        entered,
        release: () => releaseResolve(),
        sendMail: async (message) => {
            sent.push(message);

            if (!gateUsed) {
                gateUsed = true;
                enteredResolve();
                await released;
            }

            return { messageId: `gated-${crypto.randomUUID()}` };
        }
    };
};

const uniqueTarget = (label) =>
    `${label}_${crypto.randomBytes(6).toString("hex")}@example.test`;

const runGated = async (userId, newEmail, password, during) => {
    const gate = createGate(1);
    emailChangeService._testHooks.setAfterPasswordCompare(() => gate.hook());
    const promise = emailChangeService.requestEmailChange(userId, {
        new_email: newEmail,
        current_password: password
    });

    await gate.entered;
    await during();
    gate.release();
    const result = await promise;
    emailChangeService._testHooks.reset();
    return result;
};

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

const emailChangeInvalidatesOldAddress = async () => {
    const user = await createAccount("happy");
    const target = uniqueTarget("happy_target");
    resetEmails();

    const response = await request("/users/email-change", {
        method: "POST",
        token: user.token,
        body: { new_email: target, current_password: PASSWORD }
    });
    const body = expectStatus(response, 200);
    assert.equal(typeof body.message, "string");

    await deliverQueuedEmails();
    const otp = latestOtpFor(target);

    // PATCH /users/update must refuse to change the address directly.
    const direct = await request("/users/update", {
        method: "PATCH",
        token: user.token,
        body: { email: uniqueTarget("stolen") }
    });
    assert.equal(direct.status, 400);
    assert.match(String(direct.body), /Invalid field: email/);

    const verified = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: target, otp }
    });
    expectStatus(verified, 200);

    // The pre-change JWT remains valid and now reports the new address.
    const profile = expectStatus(
        await request("/users/profile", { token: user.token }),
        200
    );
    assert.equal(profile.email, target);

    const remaining = await db.get(
        `SELECT kind, recipient, status
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_COMPLETED_NOTICE'`
    );
    assert.ok(remaining, "completed notice should be enqueued");
    assert.equal(remaining.recipient, user.email.toLowerCase());
};

const takenAddressProtection = async () => {
    const attacker = await createAccount("requester");
    const owner = await createAccount("owner");
    const free = await createAccount("free");

    resetEmails();

    const takenTarget = owner.email.toUpperCase();
    const takenResponse = await request("/users/email-change", {
        method: "POST",
        token: attacker.token,
        body: { new_email: takenTarget, current_password: PASSWORD }
    });
    const takenBody = expectStatus(takenResponse, 200);

    // A genuinely free address returns a byte-identical response.
    const freeTarget = uniqueTarget("free_target");
    const freeResponse = await request("/users/email-change", {
        method: "POST",
        token: free.token,
        body: { new_email: freeTarget, current_password: PASSWORD }
    });
    const freeBody = expectStatus(freeResponse, 200);
    assert.deepEqual(takenBody, freeBody);

    const blocked = await db.get(
        `SELECT status, otp_hash
           FROM email_change_requests
          WHERE user_id = ?
          ORDER BY change_id DESC
          LIMIT 1`,
        [attacker.id]
    );
    assert.equal(blocked.status, "BLOCKED");
    assert.equal(blocked.otp_hash, null);

    const requesterOtpCount = await db.get(
        `SELECT COUNT(*) AS total
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_OTP'
            AND related_change_id IN (
                SELECT change_id FROM email_change_requests WHERE user_id = ?
            )`,
        [attacker.id]
    );
    assert.equal(requesterOtpCount.total, 0);

    // A second request for the same taken address does not duplicate the notice.
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: attacker.token,
            body: { new_email: takenTarget, current_password: PASSWORD }
        }),
        200
    );

    await deliverQueuedEmails();

    const notices = readEmails().filter(
        (email) => email.to === owner.email.toLowerCase()
    );
    assert.equal(notices.length, 1, "owner receives exactly one neutral notice");
    assert.equal(notices[0].text.includes(attacker.username), false);
    assert.equal(notices[0].text.includes(attacker.email), false);
    assert.equal(/code is \d{6}/.test(notices[0].text), false);

    const verify = await request("/users/email-change/verify", {
        method: "POST",
        token: attacker.token,
        body: { new_email: takenTarget.toLowerCase(), otp: "123456" }
    });
    assert.equal(verify.status, 400);
};

const authorizationLockConcurrency = async () => {
    // C1 - lock established while a correct password is inside bcrypt.
    const c1 = await createAccount("c1");
    const c1Result = await runGated(c1.id, uniqueTarget("c1_target"), PASSWORD, async () => {
        await seedLock(c1.id, Date.now() + 900000);
    });
    assert.equal(c1Result.status, 429);
    assert.ok(c1Result.retryAfterSeconds >= 1);

    let row = await readAttempts(c1.id);
    assert.equal(row.failed_count, 5);
    const c1LockedUntil = row.locked_until;

    let requests = await db.get(
        "SELECT COUNT(*) AS total FROM email_change_requests WHERE user_id = ?",
        [c1.id]
    );
    assert.equal(requests.total, 0);
    let outbox = await db.get(
        "SELECT COUNT(*) AS total FROM email_outbox WHERE related_change_id IS NOT NULL"
    );
    assert.equal(outbox.total, 0);

    // C2 - lock established while a wrong password is inside bcrypt returns 429.
    const c2 = await createAccount("c2");
    const c2Result = await runGated(c2.id, uniqueTarget("c2_target"), WRONG_PASSWORD, async () => {
        await seedLock(c2.id, Date.now() + 900000);
    });
    assert.equal(c2Result.status, 429);

    row = await readAttempts(c2.id);
    assert.equal(row.failed_count, 5);
    assert.ok(row.locked_until > Date.now());

    // C3 - a lock that expires while bcrypt runs lets the request through.
    const c3 = await createAccount("c3");
    const c3Target = uniqueTarget("c3_target");
    const c3Result = await runGated(c3.id, c3Target, PASSWORD, async () => {
        await seedLock(c3.id, Date.now() - 1000);
    });
    assert.equal(c3Result.status, 200);

    row = await readAttempts(c3.id);
    assert.equal(row, undefined);

    const c3Request = await db.get(
        `SELECT status FROM email_change_requests WHERE user_id = ? ORDER BY change_id DESC LIMIT 1`,
        [c3.id]
    );
    assert.equal(c3Request.status, "PENDING");

    // C4 - ten concurrent failures keep a single, non-extending lock.
    const c4 = await createAccount("c4");
    const c4Target = uniqueTarget("c4_target");
    const gate = createGate(10);
    emailChangeService._testHooks.setAfterPasswordCompare(() => gate.hook());

    const attempts = Array.from({ length: 10 }, () =>
        emailChangeService.requestEmailChange(c4.id, {
            new_email: c4Target,
            current_password: WRONG_PASSWORD
        })
    );

    await gate.entered;
    gate.release();
    const results = await Promise.all(attempts);
    emailChangeService._testHooks.reset();

    const unauthorized = results.filter((result) => result.status === 401);
    const locked = results.filter((result) => result.status === 429);
    assert.equal(unauthorized.length, 4);
    assert.equal(locked.length, 6);

    row = await readAttempts(c4.id);
    assert.equal(row.failed_count, 5);
    const lockedUntil = row.locked_until;

    const extra = await emailChangeService.requestEmailChange(c4.id, {
        new_email: c4Target,
        current_password: PASSWORD
    });
    assert.equal(extra.status, 429);

    const afterExtra = await readAttempts(c4.id);
    assert.equal(afterExtra.locked_until, lockedUntil);
    assert.equal(afterExtra.failed_count, 5);

    // C5 - precedence: locked beats stale password; stale beats unlocked.
    const c5 = await createAccount("c5");
    const c5Locked = await runGated(c5.id, uniqueTarget("c5_target"), PASSWORD, async () => {
        await seedLock(c5.id, Date.now() + 900000);
    });
    assert.equal(c5Locked.status, 429);

    // Expire the lock so the early check passes and the request reaches bcrypt.
    await db.run(
        "UPDATE email_change_password_attempts SET locked_until = ? WHERE user_id = ?",
        [Date.now() - 1000, c5.id]
    );

    const c5Stale = await runGated(c5.id, uniqueTarget("c5_target"), PASSWORD, async () => {
        await db.run("UPDATE users SET password = ? WHERE user_id = ?", [
            await bcrypt.hash("DifferentPassword123", 10),
            c5.id
        ]);
    });
    assert.equal(c5Stale.status, 409);

    // C6 - Retry-After reflects the remaining lock time, not the full window.
    const c6 = await createAccount("c6");
    const c6Result = await runGated(c6.id, uniqueTarget("c6_target"), PASSWORD, async () => {
        await seedLock(c6.id, Date.now() + 300000);
    });
    assert.equal(c6Result.status, 429);
    assert.equal(Number.isInteger(c6Result.retryAfterSeconds), true);
    assert.ok(c6Result.retryAfterSeconds >= 1);
    assert.ok(c6Result.retryAfterSeconds <= 900);
    assert.ok(
        Math.abs(c6Result.retryAfterSeconds - 300) <= 2,
        `expected roughly 300 seconds, received ${c6Result.retryAfterSeconds}`
    );

    // C7 - the lock survives a database restart and is still authoritative.
    const c7 = await createAccount("c7");
    await seedLock(c7.id, Date.now() + 900000);

    await db.close();
    delete require.cache[require.resolve("../../database/database")];
    delete require.cache[require.resolve("../../services/emailChangeService")];
    const freshInit = require("../../database/database");
    const freshService = require("../../services/emailChangeService");
    db = await freshInit();

    const persisted = await db.get(
        "SELECT locked_until FROM email_change_password_attempts WHERE user_id = ?",
        [c7.id]
    );
    assert.ok(persisted.locked_until > Date.now());

    const c7Early = await freshService.requestEmailChange(c7.id, {
        new_email: uniqueTarget("c7_target"),
        current_password: PASSWORD
    });
    assert.equal(c7Early.status, 429);

    await db.run(
        "DELETE FROM email_change_password_attempts WHERE user_id = ?",
        [c7.id]
    );

    const c7Gate = createGate(1);
    freshService._testHooks.setAfterPasswordCompare(() => c7Gate.hook());
    const c7Promise = freshService.requestEmailChange(c7.id, {
        new_email: uniqueTarget("c7_target"),
        current_password: PASSWORD
    });
    await c7Gate.entered;
    await db.run(
        `INSERT INTO email_change_password_attempts (
            user_id, failed_count, window_started_at, locked_until, updated_at
         ) VALUES (?, 5, ?, ?, ?)`,
        [c7.id, Date.now(), Date.now() + 900000, Date.now()]
    );
    c7Gate.release();
    const c7Result = await c7Promise;
    freshService._testHooks.reset();
    assert.equal(c7Result.status, 429);
};

const otpAndLimits = async () => {
    // Wrong OTP attempts exhaust and invalidate the request.
    const user = await createAccount("otp");
    const target = uniqueTarget("otp_target");
    resetEmails();

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const otp = latestOtpFor(target);

    const wrong = "000000" === otp ? "111111" : "000000";

    for (let attempt = 1; attempt <= 4; attempt += 1) {
        const response = await request("/users/email-change/verify", {
            method: "POST",
            token: user.token,
            body: { new_email: target, otp: wrong }
        });
        assert.equal(response.status, 400);
    }

    const exhausted = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: target, otp: wrong }
    });
    assert.equal(exhausted.status, 429);

    const invalidated = await db.get(
        `SELECT status FROM email_change_requests WHERE user_id = ? ORDER BY change_id DESC LIMIT 1`,
        [user.id]
    );
    assert.equal(invalidated.status, "INVALIDATED");

    // A resend invalidates the previous code.
    const resendTarget = uniqueTarget("resend_target");
    resetEmails();
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: resendTarget, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const firstCode = latestOtpFor(resendTarget);

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: resendTarget, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const secondCode = latestOtpFor(resendTarget);

    const stale = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: resendTarget, otp: firstCode }
    });
    assert.equal(stale.status, 400);

    expectStatus(
        await request("/users/email-change/verify", {
            method: "POST",
            token: user.token,
            body: { new_email: resendTarget, otp: secondCode }
        }),
        200
    );

    // An expired request rejects even a correct code.
    const expiryTarget = uniqueTarget("expiry_target");
    resetEmails();
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: expiryTarget, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const expiryCode = latestOtpFor(expiryTarget);

    await db.run(
        `UPDATE email_change_requests
            SET expires_at = ?
          WHERE user_id = ? AND status = 'PENDING'`,
        [Date.now() - 1000, user.id]
    );

    const expired = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: expiryTarget, otp: expiryCode }
    });
    assert.equal(expired.status, 400);

    // Concurrent verifies: exactly one succeeds.
    const race = await createAccount("verifyrace");
    const raceTarget = uniqueTarget("verify_target");
    resetEmails();
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: race.token,
            body: { new_email: raceTarget, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const raceCode = latestOtpFor(raceTarget);

    const verifyResults = await Promise.all(
        Array.from({ length: 10 }, () =>
            request("/users/email-change/verify", {
                method: "POST",
                token: race.token,
                body: { new_email: raceTarget, otp: raceCode }
            })
        )
    );

    assert.equal(
        verifyResults.filter((result) => result.status === 200).length,
        1
    );

    // Cancellation invalidates the pending code.
    const cancel = await createAccount("cancel");
    const cancelTarget = uniqueTarget("cancel_target");
    resetEmails();
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: cancel.token,
            body: { new_email: cancelTarget, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const cancelCode = latestOtpFor(cancelTarget);

    expectStatus(
        await request("/users/email-change", {
            method: "DELETE",
            token: cancel.token
        }),
        200
    );

    const cancelled = await request("/users/email-change/verify", {
        method: "POST",
        token: cancel.token,
        body: { new_email: cancelTarget, otp: cancelCode }
    });
    assert.equal(cancelled.status, 400);
};

const passwordChangeInvalidatesRequest = async () => {
    const user = await createAccount("reset");
    const target = uniqueTarget("reset_target");
    resetEmails();

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );
    await deliverQueuedEmails();
    const code = latestOtpFor(target);

    // A password reset replaces the stored hash; the pending change must die.
    await db.run("UPDATE users SET password = ? WHERE user_id = ?", [
        await bcrypt.hash("AfterResetPassword123", 10),
        user.id
    ]);

    const stale = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: target, otp: code }
    });
    assert.equal(stale.status, 409);

    const invalidated = await db.get(
        `SELECT status FROM email_change_requests WHERE user_id = ? ORDER BY change_id DESC LIMIT 1`,
        [user.id]
    );
    assert.equal(invalidated.status, "INVALIDATED");

    // Existing JWTs remain valid after a credential change.
    expectStatus(
        await request("/users/profile", { token: user.token }),
        200
    );
};

const addressRace = async () => {
    const first = await createAccount("racefirst");
    const second = await createAccount("racesecond");
    const target = uniqueTarget("shared_target");

    resetEmails();

    for (const user of [first, second]) {
        expectStatus(
            await request("/users/email-change", {
                method: "POST",
                token: user.token,
                body: { new_email: target, current_password: PASSWORD }
            }),
            200
        );
    }

    await deliverQueuedEmails();
    const emails = readEmails().filter((email) => email.to === target);
    assert.equal(emails.length, 2);
    const firstCode = extractOtp(emails[0].text);
    const secondCode = extractOtp(emails[1].text);

    const firstVerify = await request("/users/email-change/verify", {
        method: "POST",
        token: first.token,
        body: { new_email: target, otp: firstCode }
    });
    const secondVerify = await request("/users/email-change/verify", {
        method: "POST",
        token: second.token,
        body: { new_email: target, otp: secondCode }
    });

    assert.equal(firstVerify.status, 200);
    assert.equal(secondVerify.status, 400);

    const owners = await db.all(
        "SELECT user_id FROM users WHERE lower(email) = ?",
        [target]
    );
    assert.equal(owners.length, 1);
    assert.equal(owners[0].user_id, first.id);

    // Duplicate registration of a taken address is still a 409.
    const duplicate = await request("/users/register", {
        method: "POST",
        body: {
            name: "Duplicate",
            user_name: `dup_${crypto.randomBytes(4).toString("hex")}`,
            email: target.toUpperCase(),
            password: PASSWORD,
            phone: String(9000000000 + sequence + 100)
        }
    });
    assert.equal(duplicate.status, 409);
};

const outboxCancelDuringDelivery = async () => {
    const user = await createAccount("cancelrace");
    const target = uniqueTarget("cancelrace_target");
    resetEmails();

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const change = await latestRequest(user.id);
    const transport = createGatedTransport();
    const drain = drainOutboxOnce({ transport, limit: 1 });

    let otp;

    try {
        await transport.entered;
        assert.equal(transport.sent.length, 1);
        otp = extractOtp(transport.sent[0].text);
        assert.ok(otp, "expected the in-flight email to carry an OTP");

        // Cancel while the OTP is already inside the transport.
        expectStatus(
            await request("/users/email-change", {
                method: "DELETE",
                token: user.token
            }),
            200
        );

        const pending = await db.get(
            `SELECT COUNT(*) AS total
               FROM email_outbox
              WHERE kind = 'EMAIL_CHANGE_OTP'
                AND related_change_id = ?
                AND status = 'PENDING'`,
            [change.change_id]
        );
        assert.equal(pending.total, 0);
    } finally {
        transport.release();
        await drain;
    }

    // The started delivery is not claimed to be cancelled; it completes.
    const row = await outboxRowForChange(change.change_id);
    assert.equal(row.status, "SENT");

    const cancelled = await db.get(
        "SELECT status FROM email_change_requests WHERE change_id = ?",
        [change.change_id]
    );
    assert.equal(cancelled.status, "INVALIDATED");

    // The stale code arrives but can no longer be verified.
    const stale = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: target, otp }
    });
    assert.equal(stale.status, 400);
};

const outboxVerifyDuringDelivery = async () => {
    const user = await createAccount("verifyraceoutbox");
    const target = uniqueTarget("verifyraceoutbox_target");
    resetEmails();

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const change = await latestRequest(user.id);
    const transport = createGatedTransport();
    const drain = drainOutboxOnce({ transport, limit: 1 });

    let otp;

    try {
        await transport.entered;
        otp = extractOtp(transport.sent[0].text);
        assert.ok(otp, "expected the in-flight email to carry an OTP");

        // Verify while the OTP is already inside the transport.
        expectStatus(
            await request("/users/email-change/verify", {
                method: "POST",
                token: user.token,
                body: { new_email: target, otp }
            }),
            200
        );
    } finally {
        transport.release();
        await drain;
    }

    const row = await outboxRowForChange(change.change_id);
    assert.equal(row.status, "SENT");

    const consumed = await db.get(
        "SELECT status FROM email_change_requests WHERE change_id = ?",
        [change.change_id]
    );
    assert.equal(consumed.status, "CONSUMED");

    const replay = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: target, otp }
    });
    assert.equal(replay.status, 400);
};

const outboxResendDuringDelivery = async () => {
    const user = await createAccount("resendraceoutbox");
    const target = uniqueTarget("resendraceoutbox_target");
    resetEmails();

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const first = await latestRequest(user.id);
    const transport = createGatedTransport();
    const drain = drainOutboxOnce({ transport, limit: 1 });

    let firstOtp;

    try {
        await transport.entered;
        firstOtp = extractOtp(transport.sent[0].text);
        assert.ok(firstOtp, "expected the in-flight email to carry an OTP");

        // Resend to the same address while the first code is in flight.
        expectStatus(
            await request("/users/email-change", {
                method: "POST",
                token: user.token,
                body: { new_email: target, current_password: PASSWORD }
            }),
            200
        );
    } finally {
        transport.release();
        await drain;
    }

    const firstRow = await outboxRowForChange(first.change_id);
    assert.equal(firstRow.status, "SENT");

    const firstRequest = await db.get(
        "SELECT status FROM email_change_requests WHERE change_id = ?",
        [first.change_id]
    );
    assert.equal(firstRequest.status, "INVALIDATED");

    await deliverQueuedEmails();
    const secondOtp = latestOtpFor(target);
    assert.notEqual(secondOtp, firstOtp);

    const stale = await request("/users/email-change/verify", {
        method: "POST",
        token: user.token,
        body: { new_email: target, otp: firstOtp }
    });
    assert.equal(stale.status, 400);

    expectStatus(
        await request("/users/email-change/verify", {
            method: "POST",
            token: user.token,
            body: { new_email: target, otp: secondOtp }
        }),
        200
    );

    const owner = await db.get(
        "SELECT email FROM users WHERE user_id = ?",
        [user.id]
    );
    assert.equal(owner.email, target);
};

const outboxPendingSuperseded = async () => {
    const user = await createAccount("pendingsupersede");
    const target = uniqueTarget("pendingsupersede_target");
    resetEmails();

    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const first = await latestRequest(user.id);

    // Resend before the first code has been claimed by the dispatcher.
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const second = await latestRequest(user.id);
    assert.notEqual(first.change_id, second.change_id);

    const firstRow = await outboxRowForChange(first.change_id);
    assert.equal(firstRow.status, "FAILED");
    assert.equal(firstRow.last_error, "superseded");
    assert.equal(firstRow.body_ciphertext, null);

    const firstRequest = await db.get(
        "SELECT status FROM email_change_requests WHERE change_id = ?",
        [first.change_id]
    );
    assert.equal(firstRequest.status, "INVALIDATED");

    await deliverQueuedEmails();
    const code = latestOtpFor(target);

    expectStatus(
        await request("/users/email-change/verify", {
            method: "POST",
            token: user.token,
            body: { new_email: target, otp: code }
        }),
        200
    );
};

const passwordResetInvalidatesEmailChange = async () => {
    const user = await createAccount("passwordreset");
    const newPassword = "ResetByCustomer123";
    resetEmails();

    // A notice from an earlier, already-consumed change must survive.
    const completedChangeId = await seedConsumedChangeWithNotice(
        user,
        "passwordreset_completed"
    );

    const target = uniqueTarget("passwordreset_target");
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const pending = await latestRequest(user.id);
    assert.equal(pending.status, "PENDING");
    assert.equal(pending.new_email, target);

    const queuedOtp = await outboxRowForChange(pending.change_id);
    assert.equal(queuedOtp.status, "PENDING");
    assert.ok(queuedOtp.body_ciphertext, "OTP should still be queued");

    // A second customer's pending change is unrelated and must survive too.
    const other = await createAccount("passwordresetother");
    const otherTarget = uniqueTarget("passwordreset_other_target");
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: other.token,
            body: { new_email: otherTarget, current_password: PASSWORD }
        }),
        200
    );

    const otherPending = await latestRequest(other.id);
    const otherOtp = await outboxRowForChange(otherPending.change_id);
    assert.equal(otherOtp.status, "PENDING");

    const resetOtp = "135790";
    await seedPasswordReset(user.id, resetOtp);

    expectStatus(
        await request("/users/reset-password", {
            method: "POST",
            body: {
                email: user.email,
                otp: resetOtp,
                newPassword
            }
        }),
        200
    );

    const invalidated = await db.get(
        `SELECT status, resolved_at
           FROM email_change_requests
          WHERE change_id = ?`,
        [pending.change_id]
    );
    assert.equal(invalidated.status, "INVALIDATED");
    assert.ok(invalidated.resolved_at, "resolved_at should be recorded");

    const retired = await outboxRowForChange(pending.change_id);
    assert.equal(retired.status, "FAILED");
    assert.equal(retired.last_error, "password_reset");
    assert.equal(retired.body_ciphertext, null);

    // Completed notice is untouched.
    const completedNotice = await db.get(
        `SELECT status, body_ciphertext
           FROM email_outbox
          WHERE kind = 'EMAIL_CHANGE_COMPLETED_NOTICE'
            AND related_change_id = ?`,
        [completedChangeId]
    );
    assert.equal(completedNotice.status, "PENDING");
    assert.ok(completedNotice.body_ciphertext);

    // The other customer's request and code are untouched.
    const otherRequest = await db.get(
        `SELECT status FROM email_change_requests WHERE change_id = ?`,
        [otherPending.change_id]
    );
    assert.equal(otherRequest.status, "PENDING");

    const otherOtpAfter = await outboxRowForChange(otherPending.change_id);
    assert.equal(otherOtpAfter.status, "PENDING");
    assert.ok(otherOtpAfter.body_ciphertext);

    // The password reset revokes the JWT issued before it.
    const revokedProfile = await request("/users/profile", {
        token: user.token
    });
    assert.equal(revokedProfile.status, 401);

    const relogin = expectStatus(
        await request("/users/login", {
            method: "POST",
            body: { user_name: user.username, password: newPassword }
        }),
        200
    );
    assert.equal(typeof relogin.token, "string");

    // The invalidated code can no longer be verified, even with the fresh
    // token issued after the reset.
    const staleVerify = await request("/users/email-change/verify", {
        method: "POST",
        token: relogin.token,
        body: { new_email: target, otp: "000000" }
    });
    assert.equal(staleVerify.status, 400);

    // Existing password-reset behaviour is preserved.
    const resetRow = await db.get(
        "SELECT user_id FROM password_resets WHERE user_id = ?",
        [user.id]
    );
    assert.equal(resetRow, undefined, "reset OTP must be consumed");

    const profile = expectStatus(
        await request("/users/profile", { token: relogin.token }),
        200
    );
    assert.equal(profile.email, user.email, "email change never completed");

    const oldPassword = await request("/users/login", {
        method: "POST",
        body: { user_name: user.username, password: PASSWORD }
    });
    assert.equal(oldPassword.status, 401);
};

const passwordResetFailureRollsBack = async () => {
    const user = await createAccount("passwordrollback");
    const newPassword = "RollbackPassword123";
    resetEmails();

    const target = uniqueTarget("passwordrollback_target");
    expectStatus(
        await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: { new_email: target, current_password: PASSWORD }
        }),
        200
    );

    const pending = await latestRequest(user.id);
    assert.equal(pending.status, "PENDING");

    const queuedBefore = await outboxRowForChange(pending.change_id);
    assert.equal(queuedBefore.status, "PENDING");
    assert.ok(queuedBefore.body_ciphertext);

    const resetOtp = "246802";
    await seedPasswordReset(user.id, resetOtp);

    // Force the retirement helper to fail after the request was invalidated
    // inside the transaction, so the rollback has to undo both writes.
    await db.exec(`
        CREATE TRIGGER email_outbox_block_password_reset
        BEFORE UPDATE ON email_outbox
        WHEN NEW.last_error = 'password_reset'
        BEGIN
            SELECT RAISE(ABORT, 'forced password reset outbox failure');
        END;
    `);

    let failedResponse;

    try {
        failedResponse = await request("/users/reset-password", {
            method: "POST",
            body: { email: user.email, otp: resetOtp, newPassword }
        });
    } finally {
        await db.exec("DROP TRIGGER IF EXISTS email_outbox_block_password_reset");
    }

    assert.equal(failedResponse.status, 500);

    const requestAfter = await db.get(
        `SELECT status, resolved_at
           FROM email_change_requests
          WHERE change_id = ?`,
        [pending.change_id]
    );
    assert.equal(requestAfter.status, "PENDING");
    assert.equal(requestAfter.resolved_at, null);

    const queuedAfter = await outboxRowForChange(pending.change_id);
    assert.equal(queuedAfter.status, "PENDING");
    assert.equal(queuedAfter.last_error, null);
    assert.ok(queuedAfter.body_ciphertext);

    const resetRowAfter = await db.get(
        "SELECT attempts FROM password_resets WHERE user_id = ?",
        [user.id]
    );
    assert.ok(resetRowAfter, "reset OTP must survive the rollback");

    // The password was not changed either.
    expectStatus(
        await request("/users/login", {
            method: "POST",
            body: { user_name: user.username, password: PASSWORD }
        }),
        200
    );

    const rejected = await request("/users/login", {
        method: "POST",
        body: { user_name: user.username, password: newPassword }
    });
    assert.equal(rejected.status, 401);

    // Once the failure is cleared the same reset succeeds and invalidates.
    expectStatus(
        await request("/users/reset-password", {
            method: "POST",
            body: { email: user.email, otp: resetOtp, newPassword }
        }),
        200
    );

    const requestRecovered = await db.get(
        `SELECT status FROM email_change_requests WHERE change_id = ?`,
        [pending.change_id]
    );
    assert.equal(requestRecovered.status, "INVALIDATED");

    const queuedRecovered = await outboxRowForChange(pending.change_id);
    assert.equal(queuedRecovered.status, "FAILED");
    assert.equal(queuedRecovered.last_error, "password_reset");
    assert.equal(queuedRecovered.body_ciphertext, null);
};

const queueTimeout503 = async () => {
    const user = await createAccount("queuetimeout");
    const now = Date.now();

    await db.run(
        `INSERT INTO email_change_password_attempts (
            user_id, failed_count, window_started_at, locked_until, updated_at
         ) VALUES (?, 2, ?, NULL, ?)`,
        [user.id, now, now]
    );

    const before = await readAttempts(user.id);
    let releaseBlock;
    let blocker = null;

    emailChangeService._testHooks.setAfterPasswordCompare(() => {
        // Occupy the queue after the password check, then let the service
        // enqueue its write transaction behind this never-resolving task.
        blocker = initializedb.runExclusive(
            () =>
                new Promise((resolve) => {
                    releaseBlock = resolve;
                }),
            { label: "queue-timeout-blocker", timeoutMs: 0 }
        );
    });

    let response;

    try {
        response = await request("/users/email-change", {
            method: "POST",
            token: user.token,
            body: {
                new_email: uniqueTarget("queuetimeout_target"),
                current_password: PASSWORD
            }
        });
    } finally {
        emailChangeService._testHooks.reset();

        if (releaseBlock) {
            releaseBlock();
        }

        if (blocker) {
            await blocker;
        }
    }

    assert.equal(response.status, 503);
    assert.equal(response.body.message, "Unable to process, please retry");

    const after = await readAttempts(user.id);
    assert.deepEqual(after, before);

    const requests = await db.get(
        `SELECT COUNT(*) AS total
           FROM email_change_requests
          WHERE user_id = ?`,
        [user.id]
    );
    assert.equal(requests.total, 0);

    const outbox = await db.get(
        "SELECT COUNT(*) AS total FROM email_outbox"
    );
    assert.equal(outbox.total, 0);
};

const scenarios = {
    "email-change-invalidates-old-address": emailChangeInvalidatesOldAddress,
    "taken-address-protection": takenAddressProtection,
    "authorization-lock-concurrency": authorizationLockConcurrency,
    "otp-and-limits": otpAndLimits,
    "password-change-invalidates-request": passwordChangeInvalidatesRequest,
    "password-reset-invalidates-email-change": passwordResetInvalidatesEmailChange,
    "password-reset-failure-rolls-back": passwordResetFailureRollsBack,
    "address-race": addressRace,
    "outbox-cancel-during-delivery": outboxCancelDuringDelivery,
    "outbox-verify-during-delivery": outboxVerifyDuringDelivery,
    "outbox-resend-during-delivery": outboxResendDuringDelivery,
    "outbox-pending-superseded": outboxPendingSuperseded,
    "queue-timeout-503": queueTimeout503
};

const closeServer = (instance) =>
    new Promise((resolve, reject) => {
        instance.close((error) => (error ? reject(error) : resolve()));
    });

const run = async () => {
    const scenarioName = process.argv[2];
    const scenario = scenarios[scenarioName];

    if (!scenario) {
        throw new Error(`Unknown email-change scenario: ${scenarioName}`);
    }

    db = await initializedb();
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    await scenario();
    console.log(`Email-change scenario passed: ${scenarioName}`);
};

run()
    .catch((error) => {
        console.error(error.stack || error);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            if (server && server.listening) {
                await closeServer(server);
            }
        } catch (error) {
            console.error("Unable to close scenario server:", error.message);
            process.exitCode = 1;
        }

        try {
            if (db) {
                await db.close();
            }
        } catch (error) {
            console.error("Unable to close scenario database:", error.message);
            process.exitCode = 1;
        }
    });
