const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const nodemailer = require("nodemailer");

const assertSafeDatabasePath = require("./database-path-safety");

const backendRoot = path.resolve(__dirname, "..", "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const databasePath = process.env.DATABASE_PATH;
const scenarioRoot = process.env.HOMI_SCENARIO_TEMP_ROOT;
const scenario = process.argv[2];

if (
    !databasePath ||
    !scenarioRoot ||
    !process.env.JWT_SECRET ||
    !process.env.OTP_SECRET ||
    !process.env.RATE_LIMIT_SECRET
) {
    throw new Error("Isolated rate-limit scenario environment is incomplete");
}

assertSafeDatabasePath(databasePath, scenarioRoot, realDatabasePath);

const initializedb = require("../../database/database");
const app = require("../../app");
const rateLimitService = require("../../services/rateLimitService");

const PASSWORD = "HomiTestPassword123";
const NEW_PASSWORD = "HomiTestPassword456";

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

const expectRateLimited = (response) => {
    expectStatus(response, 429);
    assert.deepEqual(response.body, { error: "Too many requests" });

    const retryAfter = response.headers.get("retry-after");
    assert.ok(retryAfter, "expected a Retry-After header");
    assert.match(retryAfter, /^\d+$/);
    assert.ok(Number(retryAfter) >= 1);
};

const expectEmailChangeRateLimited = (response) => {
    expectStatus(response, 429);
    assert.deepEqual(response.body, {
        message: "Too many requests. Please try again later."
    });

    const retryAfter = response.headers.get("retry-after");
    assert.ok(retryAfter, "expected a Retry-After header");
    assert.match(retryAfter, /^\d+$/);
    assert.ok(Number(retryAfter) >= 1);
};

const uniqueValue = (label) => {
    sequence += 1;
    return `${label}_${process.pid}_${sequence}_${crypto
        .randomBytes(3)
        .toString("hex")}`;
};

const createAccount = async (label = "rate") => {
    const username = uniqueValue(label);
    const email = `${username}@example.test`;
    const phone = String(9000000000 + sequence);

    expectStatus(
        await request("/users/register", {
            method: "POST",
            body: {
                name: `Rate ${label}`,
                user_name: username,
                email,
                password: PASSWORD,
                phone
            }
        }),
        201
    );

    const user = await db.get(
        "SELECT user_id, user_name, email FROM users WHERE user_name = ?",
        [username]
    );
    assert.ok(user, "fixture user should exist");

    await db.run(
        "UPDATE users SET email_verified = 1 WHERE user_id = ?",
        [user.user_id]
    );

    return {
        id: user.user_id,
        username: user.user_name,
        email: user.email,
        password: PASSWORD
    };
};

const login = (username, password, headers = {}) =>
    request("/users/login", {
        method: "POST",
        headers,
        body: { user_name: username, password }
    });

const authenticate = async (account) => {
    const body = expectStatus(
        await login(account.username, account.password),
        200
    );
    assert.equal(typeof body.token, "string");
    account.token = body.token;
    return account;
};

const seedPasswordReset = async (user, otp) => {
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
        [user.id, otpHash, now + 10 * 60 * 1000, now]
    );
};

const resetPassword = (
    email,
    otp,
    newPassword = NEW_PASSWORD,
    headers = {}
) =>
    request("/users/reset-password", {
        method: "POST",
        headers,
        body: { email, otp, newPassword }
    });
const resetPasswordFromIp = resetPassword;

const requestPasswordReset = (email, headers = {}) =>
    request("/users/forgot-password", {
        method: "POST",
        headers,
        body: { email }
    });

const withMailTransport = async (sendMail, action) => {
    const originalCreateTransport = nodemailer.createTransport;
    nodemailer.createTransport = () => ({ sendMail });

    try {
        return await action();
    } finally {
        nodemailer.createTransport = originalCreateTransport;
    }
};

const requestEmailChange = (account, newEmail) =>
    request("/users/email-change", {
        method: "POST",
        token: account.token,
        body: {
            new_email: newEmail,
            current_password: PASSWORD
        }
    });

const verifyEmailChange = (account, newEmail, otp) =>
    request("/users/email-change/verify", {
        method: "POST",
        token: account.token,
        body: { new_email: newEmail, otp }
    });

const loginPairAndAccount = async () => {
    const accountA = await createAccount("pair_a");
    const accountB = await createAccount("pair_b");

    for (let attempt = 1; attempt <= 5; attempt += 1) {
        expectStatus(
            await login(accountA.username, "WrongPassword123"),
            401
        );
    }

    expectRateLimited(
        await login(accountA.username, "WrongPassword123")
    );
    expectRateLimited(
        await login(accountA.username, accountA.password)
    );

    // A different account from the same IP is unaffected.
    expectStatus(
        await login(accountB.username, accountB.password),
        200
    );

    // Unknown usernames take the same bcrypt path and return the same body.
    expectStatus(
        await login("missing_rate_limit_user", "WrongPassword123"),
        401
    );

    const rows = await db.all(
        "SELECT bucket, subject FROM rate_limit_counters"
    );
    assert.ok(rows.length > 0, "expected persisted counters");

    for (const row of rows) {
        assert.match(
            row.subject,
            /^[0-9a-f]{64}$/,
            "subjects must be HMAC digests"
        );
    }

    const serialized = JSON.stringify(rows);
    assert.equal(serialized.includes(accountA.username), false);
    assert.equal(serialized.includes(accountA.email), false);
    assert.equal(serialized.includes("127.0.0.1"), false);
};

const loginAccountLock = async () => {
    const accountA = await createAccount("account_a");
    const accountB = await createAccount("account_b");

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        expectStatus(
            await login(accountA.username, "WrongPassword123"),
            401
        );
    }

    expectRateLimited(
        await login(accountA.username, "WrongPassword123")
    );
    expectRateLimited(
        await login(accountA.username, accountA.password)
    );

    expectStatus(
        await login(accountB.username, accountB.password),
        200
    );
};

const loginIpAndSpoofing = async () => {
    const account = await createAccount("ip_spoof");

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        expectStatus(
            await login(account.username, "WrongPassword123", {
                "x-forwarded-for": `203.0.113.${attempt}`
            }),
            401
        );
    }

    // The forwarding header is ignored without TRUST_PROXY, so the fourth
    // attempt shares the same socket-IP bucket.
    expectRateLimited(
        await login(account.username, "WrongPassword123", {
            "x-forwarded-for": "203.0.113.99"
        })
    );
};

const trustedProxyIsolation = async () => {
    const account = await createAccount("trusted_proxy");

    expectStatus(
        await login(account.username, "WrongPassword123", {
            "x-forwarded-for": "203.0.113.10"
        }),
        401
    );

    expectRateLimited(
        await login(account.username, "WrongPassword123", {
            "x-forwarded-for": "203.0.113.10"
        })
    );

    // A different trusted client IP has its own bucket.
    expectStatus(
        await login(account.username, "WrongPassword123", {
            "x-forwarded-for": "203.0.113.11"
        }),
        401
    );
};

const registrationDuplicateResponses = async () => {
    const username = uniqueValue("dup");
    const email = `${username}@example.test`;
    const phone = String(9000000000 + sequence);

    expectStatus(
        await request("/users/register", {
            method: "POST",
            body: {
                name: "Duplicate",
                user_name: username,
                email,
                password: PASSWORD,
                phone
            }
        }),
        201
    );

    const duplicateUsername = await request("/users/register", {
        method: "POST",
        body: {
            name: "Duplicate",
            user_name: username,
            email: `${uniqueValue("other")}@example.test`,
            password: PASSWORD,
            phone: String(9000000000 + sequence + 1)
        }
    });
    const duplicateEmail = await request("/users/register", {
        method: "POST",
        body: {
            name: "Duplicate",
            user_name: uniqueValue("other_user"),
            email: email.toUpperCase(),
            password: PASSWORD,
            phone: String(9000000000 + sequence + 2)
        }
    });

    assert.equal(duplicateUsername.status, 409);
    assert.equal(duplicateEmail.status, 409);
    assert.equal(duplicateUsername.body, "User Name Already Exits");
    assert.equal(duplicateEmail.body, "Email Already Exits");
};

const registrationEmailLimit = async () => {
    const username = uniqueValue("email_limit");
    const email = `${username}@example.test`;

    expectStatus(
        await request("/users/register", {
            method: "POST",
            body: {
                name: "Email limit",
                user_name: username,
                email,
                password: PASSWORD,
                phone: String(9000000000 + sequence)
            }
        }),
        201
    );

    expectRateLimited(
        await request("/users/register", {
            method: "POST",
            body: {
                name: "Email limit",
                user_name: uniqueValue("email_limit_other"),
                email: email.toUpperCase(),
                password: PASSWORD,
                phone: String(9000000000 + sequence + 1)
            }
        })
    );
};

const registrationIpLimit = async () => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        const username = uniqueValue("ip_limit");
        expectStatus(
            await request("/users/register", {
                method: "POST",
                body: {
                    name: "IP limit",
                    user_name: username,
                    email: `${username}@example.test`,
                    password: PASSWORD,
                    phone: String(9000000000 + sequence)
                }
            }),
            201
        );
    }

    const username = uniqueValue("ip_limit_blocked");
    expectRateLimited(
        await request("/users/register", {
            method: "POST",
            body: {
                name: "IP limit",
                user_name: username,
                email: `${username}@example.test`,
                password: PASSWORD,
                phone: String(9000000000 + sequence)
            }
        })
    );
};

const forgotCooldownAndIsolation = async () => {
    const first = "unknown_forgot_one@example.test";
    const second = "unknown_forgot_two@example.test";

    const generic = "If the email is registered, an OTP will be sent.";

    assert.equal(
        expectStatus(
            await request("/users/forgot-password", {
                method: "POST",
                body: { email: first }
            }),
            200
        ),
        generic
    );

    expectRateLimited(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email: first }
        })
    );

    // A different address has an independent cooldown bucket.
    assert.equal(
        expectStatus(
            await request("/users/forgot-password", {
                method: "POST",
                body: { email: second }
            }),
            200
        ),
        generic
    );

    expectRateLimited(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email: second }
        })
    );
};

const forgotMailDeliveryFailure = async () => {
    const account = await createAccount("forgot_mail_failure");

    await withMailTransport(
        async () => {
            throw new Error("test transport failure");
        },
        async () => {
            const response = await requestPasswordReset(account.email);
            assert.equal(response.status, 500);
            assert.equal(response.body, "Unable to process password reset");
        }
    );

    const pendingReset = await db.get(
        "SELECT user_id FROM password_resets WHERE user_id = ?",
        [account.id]
    );
    assert.equal(pendingReset, undefined);
};

const forgotAccountIssuanceBudget = async () => {
    const account = await createAccount("forgot_issuance_budget");
    const issuedOtps = [];
    const headersFor = (ip) => ({ "x-forwarded-for": ip });

    await withMailTransport(
        async (message) => {
            const match = /OTP is (\d{6})/.exec(message.text);
            assert.ok(match, "mail must contain the issued OTP");
            issuedOtps.push(match[1]);
        },
        async () => {
            for (const ip of ["192.0.2.10", "192.0.2.11"]) {
                const response = await requestPasswordReset(
                    account.email,
                    headersFor(ip)
                );
                assert.equal(expectStatus(response, 200),
                    "If the email is registered, an OTP will be sent.");
            }

            expectRateLimited(
                await requestPasswordReset(
                    account.email,
                    headersFor("192.0.2.12")
                )
            );
        }
    );

    assert.equal(
        issuedOtps.length,
        1,
        "a repeated request must not replace or resend an active OTP"
    );

    const subject = rateLimitService.subjectHash(
        "forgot:account:issuance:day",
        account.email.trim().toLowerCase()
    );
    const counter = await db.get(
        `SELECT hits, window_start, expires_at
           FROM rate_limit_counters
          WHERE bucket = 'forgot:account:issuance:day'
            AND subject = ?`,
        [subject]
    );
    assert.equal(counter.hits, 3);
    assert.equal(counter.expires_at - counter.window_start, 86400000);

    const activeReset = await db.get(
        `SELECT otp_hash, attempts
           FROM password_resets
          WHERE user_id = ?`,
        [account.id]
    );
    const issuedHash = crypto
        .createHmac("sha256", process.env.OTP_SECRET)
        .update(issuedOtps[0])
        .digest("hex");
    assert.equal(activeReset.otp_hash, issuedHash);
    assert.equal(activeReset.attempts, 0);
};

const forgotConcurrentIssuance = async () => {
    const account = await createAccount("forgot_concurrent_issuance");
    const issuedOtps = [];
    const genericMessage = "If the email is registered, an OTP will be sent.";

    await withMailTransport(
        async (message) => {
            const match = /OTP is (\d{6})/.exec(message.text);
            assert.ok(match, "mail must contain the issued OTP");
            issuedOtps.push(match[1]);
        },
        async () => {
            const responses = await Promise.all(
                ["192.0.2.40", "192.0.2.41", "192.0.2.42"].map((ip) =>
                    requestPasswordReset(account.email, {
                        "x-forwarded-for": ip
                    })
                )
            );
            const admitted = responses.filter(
                ({ status }) => status === 200
            );
            const limited = responses.filter(
                ({ status }) => status === 429
            );

            assert.equal(admitted.length, 2);
            assert.equal(limited.length, 1);
            for (const response of admitted) {
                assert.equal(response.body, genericMessage);
            }
            expectRateLimited(limited[0]);
        }
    );

    assert.equal(
        issuedOtps.length,
        1,
        "concurrent requests must leave one active OTP without rotation"
    );

    const activeReset = await db.get(
        `SELECT otp_hash
           FROM password_resets
          WHERE user_id = ?`,
        [account.id]
    );
    const issuedHash = crypto
        .createHmac("sha256", process.env.OTP_SECRET)
        .update(issuedOtps[0])
        .digest("hex");
    assert.equal(activeReset.otp_hash, issuedHash);
};

const forgotIpLimit = async () => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        expectStatus(
            await request("/users/forgot-password", {
                method: "POST",
                body: {
                    email: `unknown_forgot_ip_${attempt}_${process.pid}@example.test`
                }
            }),
            200
        );
    }

    expectRateLimited(
        await request("/users/forgot-password", {
            method: "POST",
            body: {
                email: `unknown_forgot_ip_3_${process.pid}@example.test`
            }
        })
    );
};

const resetOtpCycling = async () => {
    const account = await createAccount("reset_cycle");
    const other = await createAccount("reset_cycle_other");

    await seedPasswordReset(account, "111111");

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        expectStatus(
            await resetPassword(account.email, "000000"),
            400
        );
    }

    // A fresh code does not restore the persistent verification budget.
    await seedPasswordReset(account, "222222");
    expectRateLimited(
        await resetPassword(account.email, "000000")
    );

    // A different account still has its own budget.
    await seedPasswordReset(other, "333333");
    expectStatus(
        await resetPassword(other.email, "000000"),
        400
    );
};

const resetErrorsAreGeneric = async () => {
    const account = await createAccount("reset_generic");
    const expected = {
        status: 400,
        body: "Invalid or expired OTP"
    };

    const unknownAccount = await resetPassword(
        `unknown_reset_${process.pid}@example.test`,
        "000000"
    );
    assert.deepEqual(
        { status: unknownAccount.status, body: unknownAccount.body },
        expected
    );

    await seedPasswordReset(account, "123456");
    const invalidOtp = await resetPassword(account.email, "000000");
    assert.deepEqual(
        { status: invalidOtp.status, body: invalidOtp.body },
        expected
    );

    await db.run(
        `UPDATE password_resets
            SET expires_at = ?
          WHERE user_id = ?`,
        [Date.now() - 1, account.id]
    );
    const expiredOtp = await resetPassword(account.email, "000000");
    assert.deepEqual(
        { status: expiredOtp.status, body: expiredOtp.body },
        expected
    );

    await seedPasswordReset(account, "123456");
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const exhaustedOtp = await resetPassword(account.email, "000000");
        assert.deepEqual(
            { status: exhaustedOtp.status, body: exhaustedOtp.body },
            expected
        );
    }
};

const resetAccountFailureBudget = async () => {
    const account = await createAccount("reset_account_failure_budget");
    const issuedOtps = [];
    const headersFor = (ip) => ({ "x-forwarded-for": ip });
    const genericMessage = "If the email is registered, an OTP will be sent.";

    await withMailTransport(
        async (message) => {
            const match = /OTP is (\d{6})/.exec(message.text);
            assert.ok(match, "mail must contain the issued OTP");
            issuedOtps.push(match[1]);
        },
        async () => {
            assert.equal(
                expectStatus(
                    await requestPasswordReset(
                        account.email,
                        headersFor("192.0.2.20")
                    ),
                    200
                ),
                genericMessage
            );
        }
    );

    for (let attempt = 1; attempt <= 5; attempt += 1) {
        const response = await resetPasswordFromIp(
            account.email,
            "000000",
            undefined,
            headersFor("192.0.2.20")
        );
        assert.equal(response.status, 400);
    }

    const failureSubject = rateLimitService.subjectHash(
        "reset:account:failure:day",
        account.email.trim().toLowerCase()
    );
    const firstBudget = await db.get(
        `SELECT hits
           FROM rate_limit_counters
          WHERE bucket = 'reset:account:failure:day'
            AND subject = ?`,
        [failureSubject]
    );
    assert.equal(firstBudget.hits, 5);
    assert.equal(
        await db.get(
            "SELECT user_id FROM password_resets WHERE user_id = ?",
            [account.id]
        ),
        undefined,
        "the first OTP should be consumed after five failed attempts"
    );

    await withMailTransport(
        async (message) => {
            const match = /OTP is (\d{6})/.exec(message.text);
            assert.ok(match, "mail must contain the new OTP");
            issuedOtps.push(match[1]);
        },
        async () => {
            assert.equal(
                expectStatus(
                    await requestPasswordReset(
                        account.email,
                        headersFor("192.0.2.21")
                    ),
                    200
                ),
                genericMessage
            );
        }
    );

    assert.equal(issuedOtps.length, 2);
    const afterIssuance = await db.get(
        `SELECT hits
           FROM rate_limit_counters
          WHERE bucket = 'reset:account:failure:day'
            AND subject = ?`,
        [failureSubject]
    );
    assert.equal(afterIssuance.hits, 5, "issuing an OTP must not reset failures");

    const concurrentAttempts = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
            resetPasswordFromIp(
                account.email,
                "000000",
                undefined,
                headersFor(`192.0.2.${30 + index}`)
            )
        )
    );
    assert.equal(concurrentAttempts.length, 8);
    assert.ok(concurrentAttempts.every(({ status }) => status === 400));
    assert.equal(
        concurrentAttempts.filter(
            ({ body }) => body === "Invalid or expired OTP"
        ).length,
        8,
        "all account-dependent failures must use the same response"
    );

    const finalBudget = await db.get(
        `SELECT hits, window_start, expires_at
           FROM rate_limit_counters
          WHERE bucket = 'reset:account:failure:day'
            AND subject = ?`,
        [failureSubject]
    );
    assert.equal(finalBudget.hits, 8);
    assert.equal(finalBudget.expires_at - finalBudget.window_start, 86400000);

    const secondOtp = await db.get(
        "SELECT attempts FROM password_resets WHERE user_id = ?",
        [account.id]
    );
    assert.equal(secondOtp.attempts, 3);

    const ipC = await resetPasswordFromIp(
        account.email,
        "000000",
        undefined,
        headersFor("192.0.2.99")
    );
    assert.equal(ipC.status, 400);
    assert.equal(ipC.body, "Invalid or expired OTP");
    const unchangedBudget = await db.get(
        `SELECT hits
           FROM rate_limit_counters
          WHERE bucket = 'reset:account:failure:day'
            AND subject = ?`,
        [failureSubject]
    );
    assert.equal(unchangedBudget.hits, 8);
};

const resetSuccessClearsAccountFailures = async () => {
    const account = await createAccount("reset_success_clear_failures");
    let otp;

    await withMailTransport(
        async (message) => {
            const match = /OTP is (\d{6})/.exec(message.text);
            assert.ok(match, "mail must contain the issued OTP");
            otp = match[1];
        },
        async () => {
            expectStatus(await requestPasswordReset(account.email), 200);
        }
    );

    expectStatus(await resetPassword(account.email, "000000"), 400);
    expectStatus(await resetPassword(account.email, "000000"), 400);

    const failureSubject = rateLimitService.subjectHash(
        "reset:account:failure:day",
        account.email.trim().toLowerCase()
    );
    const beforeSuccess = await db.get(
        `SELECT hits
           FROM rate_limit_counters
          WHERE bucket = 'reset:account:failure:day'
            AND subject = ?`,
        [failureSubject]
    );
    assert.equal(beforeSuccess.hits, 2);

    expectStatus(await resetPassword(account.email, otp), 200);
    assert.equal(
        await db.get(
            `SELECT hits
               FROM rate_limit_counters
              WHERE bucket = 'reset:account:failure:day'
                AND subject = ?`,
            [failureSubject]
        ),
        undefined,
        "successful reset should clear the cumulative failure budget"
    );

    const issuanceSubject = rateLimitService.subjectHash(
        "forgot:account:issuance:day",
        account.email.trim().toLowerCase()
    );
    const issuanceCounter = await db.get(
        `SELECT hits
           FROM rate_limit_counters
          WHERE bucket = 'forgot:account:issuance:day'
            AND subject = ?`,
        [issuanceSubject]
    );
    assert.equal(issuanceCounter.hits, 1);
};

const resetPerOtpAttemptLimit = async () => {
    const account = await createAccount("reset_attempt_limit");
    const otp = "123456";

    await seedPasswordReset(account, otp);

    for (let attempt = 1; attempt < 5; attempt += 1) {
        const response = await resetPassword(account.email, "000000");
        assert.equal(
            expectStatus(response, 400),
            "Invalid or expired OTP"
        );
    }

    const fifthAttempt = await resetPassword(account.email, "000000");
    assert.equal(
        expectStatus(fifthAttempt, 400),
        "Invalid or expired OTP"
    );

    const resetRecord = await db.get(
        "SELECT attempts FROM password_resets WHERE user_id = ?",
        [account.id]
    );
    assert.equal(resetRecord, undefined);

    const sixthAttempt = await resetPassword(account.email, "000000");
    assert.equal(
        expectStatus(sixthAttempt, 400),
        "Invalid or expired OTP"
    );

    const counters = await db.all(
        `SELECT bucket, hits
           FROM rate_limit_counters
          WHERE bucket IN ('reset:email', 'reset:email:day', 'reset:ip')`
    );
    assert.deepEqual(
        Object.fromEntries(counters.map(({ bucket, hits }) => [bucket, hits])),
        {
            "reset:email": 6,
            "reset:email:day": 6,
            "reset:ip": 6
        }
    );
};

const resetSuccessResetsHourly = async () => {
    const account = await createAccount("reset_success");

    await seedPasswordReset(account, "444444");
    expectStatus(
        await resetPassword(account.email, "444444"),
        200
    );

    const cleared = await db.get(
        "SELECT hits FROM rate_limit_counters WHERE bucket = 'reset:email'"
    );
    assert.equal(cleared, undefined);

    // A new code can be used immediately because success clears the hourly
    // bucket, while the daily bucket is intentionally retained.
    await seedPasswordReset(account, "555555");
    expectStatus(
        await resetPassword(account.email, "555555"),
        200
    );
};

const resetDailyCap = async () => {
    const account = await createAccount("reset_daily");

    await seedPasswordReset(account, "666666");
    expectStatus(
        await resetPassword(account.email, "666666"),
        200
    );

    await seedPasswordReset(account, "777777");
    expectRateLimited(
        await resetPassword(account.email, "777777")
    );
};

const emailChangeVerifyCycling = async () => {
    const account = await createAccount("verify_cycle");
    const other = await createAccount("verify_cycle_other");
    const target = "verify_target_one@example.test";
    const nextTarget = "verify_target_two@example.test";
    const otherTarget = "verify_target_three@example.test";

    await authenticate(account);
    await authenticate(other);

    expectStatus(
        await requestEmailChange(account, target),
        200
    );

    for (let attempt = 1; attempt <= 2; attempt += 1) {
        expectStatus(
            await verifyEmailChange(account, target, "000000"),
            400
        );
    }

    expectEmailChangeRateLimited(
        await verifyEmailChange(account, target, "000000")
    );

    // Requesting a new code does not restore the verification budget.
    expectStatus(
        await requestEmailChange(account, nextTarget),
        200
    );
    expectEmailChangeRateLimited(
        await verifyEmailChange(account, nextTarget, "000000")
    );

    // Another user has an independent per-user verification bucket.
    expectStatus(
        await requestEmailChange(other, otherTarget),
        200
    );
    expectStatus(
        await verifyEmailChange(other, otherTarget, "000000"),
        400
    );
};

const emailChangeTargetDaily = async () => {
    const accountA = await createAccount("target_a");
    const accountB = await createAccount("target_b");
    const target = "shared_target_daily@example.test";
    const otherTarget = "other_target_daily@example.test";

    await authenticate(accountA);
    await authenticate(accountB);

    expectStatus(await requestEmailChange(accountA, target), 200);

    expectEmailChangeRateLimited(
        await requestEmailChange(accountB, target)
    );

    expectStatus(
        await requestEmailChange(accountB, otherTarget),
        200
    );

    expectEmailChangeRateLimited(
        await requestEmailChange(accountA, target)
    );
};

const cleanupOnlyRateLimitCounters = async () => {
    const now = Date.now();

    await db.run(
        `INSERT INTO rate_limit_counters
            (bucket, subject, window_start, expires_at, hits, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["cleanup:test", "a".repeat(64), now - 120000, now - 60000, 1, now]
    );
    await db.run(
        `INSERT INTO rate_limit_counters
            (bucket, subject, window_start, expires_at, hits, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["cleanup:test", "b".repeat(64), now, now + 60000, 1, now]
    );

    const migrationsBefore = await db.get(
        "SELECT COUNT(*) AS total FROM schema_migrations"
    );
    const removed = await rateLimitService.pruneExpired({ now });
    const migrationsAfter = await db.get(
        "SELECT COUNT(*) AS total FROM schema_migrations"
    );

    assert.equal(removed, 1);
    assert.equal(migrationsAfter.total, migrationsBefore.total);

    const expired = await db.get(
        `SELECT bucket
           FROM rate_limit_counters
          WHERE bucket = 'cleanup:test'
            AND subject = ?`,
        ["a".repeat(64)]
    );
    assert.equal(expired, undefined);

    const live = await db.get(
        `SELECT bucket
           FROM rate_limit_counters
          WHERE bucket = 'cleanup:test'
            AND subject = ?`,
        ["b".repeat(64)]
    );
    assert.ok(live, "unexpired counters must be retained");

    // A counter with an old updated_at but a future expires_at must not be
    // deleted: cleanup relies only on expires_at, not on updated_at age.
    const staleNow = now - 100000;
    await db.run(
        `INSERT INTO rate_limit_counters
            (bucket, subject, window_start, expires_at, hits, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["cleanup:stale", "c".repeat(64), now - 200000, now + 60000, 1, staleNow]
    );
    const removedStale = await rateLimitService.pruneExpired({ now });
    assert.equal(removedStale, 0, "no counters should be removed");
    const staleRow = await db.get(
        `SELECT bucket
           FROM rate_limit_counters
           WHERE bucket = 'cleanup:stale'
             AND subject = ?`,
        ["c".repeat(64)]
    );
    assert.ok(staleRow, "counter with old updated_at but future expires_at retained");

    assert.equal(await rateLimitService.pruneExpired({ now }), 0);
};

const limiterDatabaseFailure = async () => {
    const account = await createAccount("db_failure");
    const originalGet = db.get;

    const failOnce = () => {
        let failed = false;
        db.get = async (...args) => {
            const sql = typeof args[0] === "string" ? args[0] : "";

            if (!failed && sql.includes("rate_limit_counters")) {
                failed = true;
                throw new Error("simulated limiter database failure");
            }

            return originalGet(...args);
        };
    };

    failOnce();
    const failedLogin = await login(account.username, account.password);
    db.get = originalGet;
    assert.equal(failedLogin.status, 503);
    assert.deepEqual(failedLogin.body, {
        error: "Unable to process, please retry"
    });

    // The limiter was not bypassed permanently.
    expectStatus(await login(account.username, account.password), 200);

    failOnce();
    const failedRegistration = await request("/users/register", {
        method: "POST",
        body: {
            name: "DB failure",
            user_name: uniqueValue("db_failure_register"),
            email: `${uniqueValue("db_failure_register")}@example.test`,
            password: PASSWORD,
            phone: String(9000000000 + sequence)
        }
    });
    db.get = originalGet;
    assert.equal(failedRegistration.status, 503);
    assert.deepEqual(failedRegistration.body, {
        error: "Unable to process, please retry"
    });

    await authenticate(account);

    failOnce();
    const failedEmailChange = await requestEmailChange(
        account,
        "db_failure_target@example.test"
    );
    db.get = originalGet;
    assert.equal(failedEmailChange.status, 503);
    assert.deepEqual(failedEmailChange.body, {
        message: "Unable to process, please retry"
    });

    expectStatus(
        await requestEmailChange(
            account,
            "db_failure_target_after@example.test"
        ),
        200
    );

    // db.run failure path (fallback when RETURNING is unsupported).
    const failRunOnce = () => {
        let failed = false;
        const originalRun = db.run;
        db.run = async (...args) => {
            const sql = typeof args[0] === "string" ? args[0] : "";
            if (!failed && sql.includes("rate_limit_counters")) {
                failed = true;
                throw new Error("simulated limiter db.run failure");
            }
            return originalRun(...args);
        };
        return () => { db.run = originalRun; };
    };

    const restoreRun = failRunOnce();
    const failedRunLogin = await login(account.username, account.password);
    restoreRun();
    assert.equal(failedRunLogin.status, 503);
    assert.deepEqual(failedRunLogin.body, {
        error: "Unable to process, please retry"
    });

    expectStatus(await login(account.username, account.password), 200);
};

const windowExpiry = async () => {
    const subject = rateLimitService.subjectHash(
        "test:window",
        "window-subject"
    );
    const rule = {
        bucket: "test:window",
        subject,
        limit: 2,
        windowMs: 60000
    };

    let result = await rateLimitService.consume({ ...rule, now: 0 });
    assert.equal(result.allowed, true);
    assert.equal(result.hits, 1);

    result = await rateLimitService.consume({ ...rule, now: 1000 });
    assert.equal(result.allowed, true);
    assert.equal(result.hits, 2);

    result = await rateLimitService.consume({ ...rule, now: 2000 });
    assert.equal(result.allowed, false);
    assert.equal(result.hits, 3);
    assert.ok(result.retryAfterSeconds >= 1);

    const peeked = await rateLimitService.peek({ ...rule, now: 2000 });
    assert.equal(peeked.allowed, false);
    assert.equal(peeked.hits, 3);

    result = await rateLimitService.consume({ ...rule, now: 60000 });
    assert.equal(result.allowed, true);
    assert.equal(result.hits, 1);
};

const concurrentLogin = async () => {
    const account = await createAccount("concurrent");

    const responses = await Promise.all(
        Array.from({ length: 20 }, () =>
            login(account.username, "WrongPassword123")
        )
    );

    const unauthorized = responses.filter(
        (response) => response.status === 401
    );
    const limited = responses.filter(
        (response) => response.status === 429
    );

    assert.equal(responses.length, 20);
    assert.equal(
        unauthorized.length,
        5,
        `expected exactly 5 admitted failures, got ${unauthorized.length}`
    );
    assert.equal(
        limited.length,
        15,
        `expected exactly 15 throttled attempts, got ${limited.length}`
    );

    for (const response of limited) {
        expectRateLimited(response);
    }

    const pair = await db.get(
        `SELECT MAX(hits) AS hits
           FROM rate_limit_counters
          WHERE bucket = 'login:pair'`
    );
    assert.ok(
        Number(pair.hits) >= 5,
        `expected at least 5 recorded failures, got ${pair.hits}`
    );
};

const emailChangeCooldownAndHourly = async () => {
    const account = await createAccount("ec_cooldown");
    await authenticate(account);

    // First request succeeds.
    expectStatus(
        await requestEmailChange(account, `ec_cooldown_target_${process.pid}@example.test`),
        200
    );

    // Second request within the cooldown window is rejected.
    const cooldown = await requestEmailChange(account, `ec_cooldown_target2_${process.pid}@example.test`);
    assert.equal(cooldown.status, 429);
    assert.deepEqual(cooldown.body, { message: "Too many requests. Please try again later." });

    // A different user is not affected by the cooldown.
    const other = await createAccount("ec_cooldown_other");
    await authenticate(other);
    expectStatus(
        await requestEmailChange(other, `ec_cooldown_other_target_${process.pid}@example.test`),
        200
    );
};

const restartPersistence = async () => {
    const username = "restart_persistence_user";
    const email = `${username}@example.test`;
    const phone = "9000000099";
    const phase = process.env.RATE_LIMIT_PHASE;

    if (phase === "seed") {
        const existing = await db.get(
            "SELECT user_id FROM users WHERE user_name = ?",
            [username]
        );

        if (!existing) {
            expectStatus(
                await request("/users/register", {
                    method: "POST",
                    body: {
                        name: "Restart persistence",
                        user_name: username,
                        email,
                        password: PASSWORD,
                        phone
                    }
                }),
                201
            );
        }

        expectStatus(await login(username, "WrongPassword123"), 401);
        expectStatus(await login(username, "WrongPassword123"), 401);
        return;
    }

    if (phase === "check") {
        expectRateLimited(await login(username, PASSWORD));

        const pair = await db.get(
            `SELECT MAX(hits) AS hits
               FROM rate_limit_counters
              WHERE bucket = 'login:pair'`
        );
        assert.equal(Number(pair.hits), 2);
        return;
    }

    throw new Error(`Unknown restart phase: ${phase}`);
};

const loginIpDailyLimit = async () => {
    const account = await createAccount("ip_daily");
    const overrides = {
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "3",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_PAIR_MAX: "1000",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000"
    };
    // These env overrides are applied by the test harness; here we just
    // exercise the endpoint. The worker reads limits from process.env.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        expectStatus(
            await login(account.username, "WrongPassword123"),
            401
        );
    }
    expectRateLimited(
        await login(account.username, "WrongPassword123")
    );
};

const registrationIpDailyLimit = async () => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        const username = uniqueValue("ip_daily_reg");
        expectStatus(
            await request("/users/register", {
                method: "POST",
                body: {
                    name: "IP daily",
                    user_name: username,
                    email: `${username}@example.test`,
                    password: PASSWORD,
                    phone: String(9000000000 + sequence)
                }
            }),
            201
        );
    }
    const username = uniqueValue("ip_daily_reg_blocked");
    expectRateLimited(
        await request("/users/register", {
            method: "POST",
            body: {
                name: "IP daily blocked",
                user_name: username,
                email: `${username}@example.test`,
                password: PASSWORD,
                phone: String(9000000000 + sequence)
            }
        })
    );
};

const forgotEmailHourlyLimit = async () => {
    const email = `forgot_email_hourly_${process.pid}@example.test`;
    const generic = "If the email is registered, an OTP will be sent.";
    expectStatus(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email }
        }),
        200
    );
    expectStatus(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email }
        }),
        200
    );
    expectRateLimited(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email }
        })
    );
};

const forgotEmailDailyLimit = async () => {
    const email = `forgot_email_daily_${process.pid}@example.test`;
    const generic = "If the email is registered, an OTP will be sent.";
    expectStatus(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email }
        }),
        200
    );
    expectStatus(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email }
        }),
        200
    );
    expectRateLimited(
        await request("/users/forgot-password", {
            method: "POST",
            body: { email }
        })
    );
};

const forgotIpDailyLimit = async () => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        expectStatus(
            await request("/users/forgot-password", {
                method: "POST",
                body: {
                    email: `forgot_ip_daily_${attempt}_${process.pid}@example.test`
                }
            }),
            200
        );
    }
    expectRateLimited(
        await request("/users/forgot-password", {
            method: "POST",
            body: {
                email: `forgot_ip_daily_3_${process.pid}@example.test`
            }
        })
    );
};

const resetIpHourlyLimit = async () => {
    const account = await createAccount("reset_ip");
    await seedPasswordReset(account, "111111");
    expectStatus(
        await resetPassword(account.email, "000000"),
        400
    );
    expectStatus(
        await resetPassword(account.email, "000000"),
        400
    );
    expectRateLimited(
        await resetPassword(account.email, "000000")
    );
};

const emailChangeIpHourlyLimit = async () => {
    const account = await createAccount("ec_ip");
    await authenticate(account);
    expectStatus(
        await requestEmailChange(account, `ec_ip_target_${process.pid}@example.test`),
        200
    );
    expectStatus(
        await requestEmailChange(account, `ec_ip_target2_${process.pid}@example.test`),
        200
    );
    expectEmailChangeRateLimited(
        await requestEmailChange(account, `ec_ip_target3_${process.pid}@example.test`)
    );
};

const emailChangeUserDailyLimit = async () => {
    const account = await createAccount("ec_user");
    await authenticate(account);
    expectStatus(
        await requestEmailChange(account, `ec_user_target_${process.pid}@example.test`),
        200
    );
    expectStatus(
        await requestEmailChange(account, `ec_user_target2_${process.pid}@example.test`),
        200
    );
    expectEmailChangeRateLimited(
        await requestEmailChange(account, `ec_user_target3_${process.pid}@example.test`)
    );
};

const emailChangeVerifyIpLimit = async () => {
    const account = await createAccount("ec_verify_ip");
    const target = `ec_verify_ip_target_${process.pid}@example.test`;
    await authenticate(account);
    expectStatus(
        await requestEmailChange(account, target),
        200
    );
    expectStatus(
        await verifyEmailChange(account, target, "000000"),
        400
    );
    expectStatus(
        await verifyEmailChange(account, target, "000000"),
        400
    );
    expectEmailChangeRateLimited(
        await verifyEmailChange(account, target, "000000")
    );
};

const scenarios = {
    "login-pair-and-account": loginPairAndAccount,
    "login-account-lock": loginAccountLock,
    "login-ip-and-spoofing": loginIpAndSpoofing,
    "login-ip-daily-limit": loginIpDailyLimit,
    "trusted-proxy-isolation": trustedProxyIsolation,
    "registration-duplicate-responses": registrationDuplicateResponses,
    "registration-email-limit": registrationEmailLimit,
    "registration-ip-limit": registrationIpLimit,
    "registration-ip-daily-limit": registrationIpDailyLimit,
    "forgot-cooldown-and-isolation": forgotCooldownAndIsolation,
    "forgot-mail-delivery-failure": forgotMailDeliveryFailure,
    "forgot-account-issuance-budget": forgotAccountIssuanceBudget,
    "forgot-concurrent-issuance": forgotConcurrentIssuance,
    "forgot-ip-limit": forgotIpLimit,
    "forgot-email-hourly-limit": forgotEmailHourlyLimit,
    "forgot-email-daily-limit": forgotEmailDailyLimit,
    "forgot-ip-daily-limit": forgotIpDailyLimit,
    "reset-otp-cycling": resetOtpCycling,
    "reset-errors-generic": resetErrorsAreGeneric,
    "reset-account-failure-budget": resetAccountFailureBudget,
    "reset-success-clears-account-failures": resetSuccessClearsAccountFailures,
    "reset-per-otp-attempt-limit": resetPerOtpAttemptLimit,
    "reset-success-resets-hourly": resetSuccessResetsHourly,
    "reset-daily-cap": resetDailyCap,
    "reset-ip-hourly-limit": resetIpHourlyLimit,
    "email-change-verify-cycling": emailChangeVerifyCycling,
    "email-change-target-daily": emailChangeTargetDaily,
    "email-change-ip-hourly-limit": emailChangeIpHourlyLimit,
    "email-change-user-daily-limit": emailChangeUserDailyLimit,
    "email-change-verify-ip-limit": emailChangeVerifyIpLimit,
    "email-change-cooldown-and-hourly": emailChangeCooldownAndHourly,
    "cleanup-only-rate-limit-counters": cleanupOnlyRateLimitCounters,
    "limiter-database-failure": limiterDatabaseFailure,
    "window-expiry": windowExpiry,
    "concurrent-login": concurrentLogin,
    "restart-persistence": restartPersistence
};

const main = async () => {
    const run = scenarios[scenario];

    if (!run) {
        throw new Error(`Unknown rate-limit scenario: ${scenario}`);
    }

    db = await initializedb();

    await new Promise((resolve, reject) => {
        server = app.listen(0, "127.0.0.1", resolve);
        server.once("error", reject);
    });

    baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        await run();
    } finally {
        await new Promise((resolve) => {
            server.close(resolve);
            if (typeof server.closeAllConnections === "function") {
                server.closeAllConnections();
            }
        });
        await db.close();
    }
};

main().catch((error) => {
    console.error(error.stack || error);
    process.exitCode = 1;
});
