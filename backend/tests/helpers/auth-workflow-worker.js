const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const jwt = require("jsonwebtoken");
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
    !captureFile
) {
    throw new Error("Isolated scenario environment is incomplete");
}

assertSafeDatabasePath(databasePath, scenarioRoot, realDatabasePath);

const initializedb = require("../../database/database");
const app = require("../../app");

let db;
let server;
let baseUrl;
let accountSequence = 0;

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
        // Keep plain-text API responses as text.
    }

    return {
        status: response.status,
        body,
        headers: response.headers
    };
};

const expectStatus = (response, status) => {
    assert.equal(
        response.status,
        status,
        `Expected HTTP ${status}, received ${response.status}: ${JSON.stringify(response.body)}`
    );
    return response.body;
};

const expectUnauthorized = (response) => {
    expectStatus(response, 401);
    assert.equal(
        response.headers.get("www-authenticate"),
        'Bearer realm="homi"'
    );
    assert.deepEqual(response.body, { error: "Unauthorized" });
};

const createAccount = async (role = "CUSTOMER") => {
    accountSequence += 1;
    const username = `auth_${process.pid}_${accountSequence}`;
    const email = `${username}@example.test`;
    const password = "HomiTestPassword123";

    const registration = await request("/users/register", {
        method: "POST",
        body: {
            name: `Auth ${role}`,
            user_name: username,
            email,
            password,
            phone: String(9000000000 + accountSequence)
        }
    });
    expectStatus(registration, 201);

    const user = await db.get(
        "SELECT user_id FROM users WHERE user_name = ?",
        [username]
    );
    assert.ok(user, "registered fixture user should exist");

    await db.run(
        "UPDATE users SET email_verified = 1 WHERE user_id = ?",
        [user.user_id]
    );

    if (role !== "CUSTOMER") {
        await db.run(
            "UPDATE users SET role = ?, is_active = 1 WHERE user_id = ?",
            [role, user.user_id]
        );
    }

    const login = await request("/users/login", {
        method: "POST",
        body: { user_name: username, password }
    });
    const loginBody = expectStatus(login, 200);
    assert.equal(typeof loginBody.token, "string");

    return {
        id: user.user_id,
        token: loginBody.token,
        username,
        email,
        password
    };
};

const deactivate = async (user) => {
    await db.run(
        "UPDATE users SET is_active = 0 WHERE user_id = ?",
        [user.id]
    );
};

const deleteAccount = async (user) => {
    await db.run("DELETE FROM users WHERE user_id = ?", [user.id]);
};

const readTokenVersion = async (userId) => {
    const row = await db.get(
        "SELECT token_version FROM users WHERE user_id = ?",
        [userId]
    );
    return row ? row.token_version : null;
};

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

const resetPassword = async (user, otp, newPassword) => {
    await seedPasswordReset(user.id, otp);

    return request("/users/reset-password", {
        method: "POST",
        body: {
            email: user.email,
            otp,
            newPassword
        }
    });
};

const createAddress = async (customer) => {
    const response = await request("/useraddress", {
        method: "POST",
        token: customer.token,
        body: {
            address_label: "Home",
            street: "1 Auth Street",
            city: "Chennai",
            state: "Tamil Nadu",
            pincode: "600001",
            landmark: "Auth fixture"
        }
    });
    return expectStatus(response, 201).address_id;
};

const futureDate = (daysAhead) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(new Date());
    const fields = Object.fromEntries(
        parts.map((part) => [part.type, part.value])
    );
    const date = new Date(Date.UTC(
        Number(fields.year),
        Number(fields.month) - 1,
        Number(fields.day) + daysAhead
    ));

    return date.toISOString().slice(0, 10);
};

const createBooking = async (customer) => {
    const addressId = await createAddress(customer);
    const service = await db.get(
        "SELECT service_id FROM services WHERE is_active = 1 ORDER BY service_id LIMIT 1"
    );
    assert.ok(service, "initialized catalogue should contain an active service");

    const response = await request("/bookings", {
        method: "POST",
        token: customer.token,
        body: {
            service_id: service.service_id,
            address_id: addressId,
            description: "Auth workflow booking",
            preferred_date: futureDate(1),
            preferred_time: "10:00 AM"
        }
    });
    return expectStatus(response, 201).booking.booking_id;
};

const loginAndAccountState = async () => {
    const customer = await createAccount();
    const inactiveCustomer = await createAccount();
    await deactivate(inactiveCustomer);
    const deletedCustomer = await createAccount();
    await deleteAccount(deletedCustomer);

    // Active customer login succeeds.
    const activeLogin = await request("/users/login", {
        method: "POST",
        body: {
            user_name: customer.username,
            password: customer.password
        }
    });
    expectStatus(activeLogin, 200);
    assert.equal(typeof activeLogin.body.token, "string");

    // Inactive, wrong-password, and unknown-user logins are indistinguishable.
    const inactiveLogin = await request("/users/login", {
        method: "POST",
        body: {
            user_name: inactiveCustomer.username,
            password: inactiveCustomer.password
        }
    });
    const wrongPasswordLogin = await request("/users/login", {
        method: "POST",
        body: {
            user_name: customer.username,
            password: "WrongPassword123"
        }
    });
    const unknownLogin = await request("/users/login", {
        method: "POST",
        body: {
            user_name: "missing_auth_user",
            password: "WrongPassword123"
        }
    });

    for (const response of [
        inactiveLogin,
        wrongPasswordLogin,
        unknownLogin
    ]) {
        expectStatus(response, 401);
        assert.equal(response.body, "Invalid username or password");
    }

    // A token issued before deactivation is rejected on every customer surface.
    for (const route of [
        "/users/profile",
        "/useraddress",
        "/bookings",
        "/notifications",
        "/reviews"
    ]) {
        expectUnauthorized(
            await request(route, { token: inactiveCustomer.token })
        );
    }

    // A token for a deleted user is rejected on every customer surface.
    for (const route of [
        "/users/profile",
        "/useraddress",
        "/bookings",
        "/notifications",
        "/reviews"
    ]) {
        expectUnauthorized(
            await request(route, { token: deletedCustomer.token })
        );
    }

    // Deactivation also applies to provider and admin surfaces.
    const provider = await createAccount("PROVIDER");
    const admin = await createAccount("ADMIN");
    await deactivate(provider);
    await deactivate(admin);

    expectUnauthorized(
        await request("/provider/bookings", { token: provider.token })
    );
    expectUnauthorized(
        await request("/admin/bookings", { token: admin.token })
    );
};

const headerAndTokenValidation = async () => {
    const customer = await createAccount();
    const session = await request("/users/profile", {
        token: customer.token
    });
    expectStatus(session, 200);

    // Lowercase scheme is accepted.
    const lowercase = await request("/users/profile", {
        headers: { authorization: `bearer ${customer.token}` }
    });
    expectStatus(lowercase, 200);

    // Missing, malformed, and non-Bearer headers are uniform 401s.
    const malformedHeaders = [
        {},
        { authorization: "" },
        { authorization: "Bearer" },
        { authorization: `Basic ${customer.token}` },
        { authorization: customer.token },
        { authorization: `Bearer ${customer.token} extra` },
        { authorization: "Bearer  " }
    ];

    for (const headers of malformedHeaders) {
        expectUnauthorized(await request("/users/profile", { headers }));
    }

    const secret = process.env.JWT_SECRET;
    const expired = jwt.sign(
        { user_id: customer.id },
        secret,
        { expiresIn: -1 }
    );
    expectUnauthorized(
        await request("/users/profile", { token: expired })
    );

    const [tokenHeader, tokenPayload, tokenSignature] =
        customer.token.split(".");
    const tamperedPayload = tokenPayload.endsWith("A")
        ? `${tokenPayload.slice(0, -1)}B`
        : `${tokenPayload.slice(0, -1)}A`;
    const tampered = `${tokenHeader}.${tamperedPayload}.${tokenSignature}`;
    assert.notEqual(tampered, customer.token);
    expectUnauthorized(
        await request("/users/profile", { token: tampered })
    );

    const wrongSecret = jwt.sign(
        { user_id: customer.id },
        "not-the-real-secret"
    );
    expectUnauthorized(
        await request("/users/profile", { token: wrongSecret })
    );

    const hs512 = jwt.sign(
        { user_id: customer.id },
        secret,
        { algorithm: "HS512" }
    );
    expectUnauthorized(
        await request("/users/profile", { token: hs512 })
    );

    const encode = (value) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = [
        encode({ alg: "none", typ: "JWT" }),
        encode({ user_id: customer.id }),
        ""
    ].join(".");
    expectUnauthorized(
        await request("/users/profile", { token: unsigned })
    );

    const invalidClaims = [
        { user_id: String(customer.id) },
        { user_id: 0 },
        { user_id: -1 },
        { user_id: 1.5 },
        {}
    ];

    for (const payload of invalidClaims) {
        const token = jwt.sign(payload, secret);
        expectUnauthorized(await request("/users/profile", { token }));
    }
};

const roleMatrix = async () => {
    const customer = await createAccount();
    const provider = await createAccount("PROVIDER");
    const admin = await createAccount("ADMIN");

    const matrix = [
        ["/users/profile", { CUSTOMER: 200, PROVIDER: 403, ADMIN: 403 }],
        ["/useraddress", { CUSTOMER: 200, PROVIDER: 403, ADMIN: 403 }],
        ["/bookings", { CUSTOMER: 200, PROVIDER: 403, ADMIN: 403 }],
        ["/notifications", { CUSTOMER: 200, PROVIDER: 403, ADMIN: 403 }],
        ["/reviews", { CUSTOMER: 200, PROVIDER: 403, ADMIN: 403 }],
        ["/provider/bookings", { CUSTOMER: 403, PROVIDER: 200, ADMIN: 403 }],
        ["/provider/reviews", { CUSTOMER: 403, PROVIDER: 200, ADMIN: 403 }],
        ["/admin/bookings", { CUSTOMER: 403, PROVIDER: 403, ADMIN: 200 }]
    ];

    const accounts = { CUSTOMER: customer, PROVIDER: provider, ADMIN: admin };

    for (const [route, expectations] of matrix) {
        for (const [role, expectedStatus] of Object.entries(expectations)) {
            const response = await request(route, {
                token: accounts[role].token
            });
            expectStatus(response, expectedStatus);

            if (expectedStatus === 403) {
                assert.deepEqual(response.body, { error: "Forbidden" });
                assert.equal(
                    response.headers.get("www-authenticate"),
                    null,
                    "403 responses must not advertise a Bearer challenge"
                );
            }
        }
    }
};

const ownershipAndConcurrency = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();

    const addressId = await createAddress(customer);
    expectStatus(
        await request(`/useraddress/${addressId}`, {
            token: otherCustomer.token
        }),
        404
    );
    expectStatus(
        await request(`/useraddress/${addressId}`, {
            method: "PATCH",
            token: otherCustomer.token,
            body: { city: "Madurai" }
        }),
        404
    );
    expectStatus(
        await request(`/useraddress/${addressId}`, {
            method: "DELETE",
            token: otherCustomer.token
        }),
        404
    );

    const bookingId = await createBooking(customer);
    expectStatus(
        await request(`/bookings/${bookingId}`, {
            token: otherCustomer.token
        }),
        404
    );
    expectStatus(
        await request(`/bookings/${bookingId}/cancel`, {
            method: "PATCH",
            token: otherCustomer.token,
            body: {
                reason_code: "CHANGE_OF_PLANS",
                reason_details: "Cross-customer cancellation attempt"
            }
        }),
        404
    );

    // Concurrent authenticated reads must stay compatible with the FIFO queue.
    const reads = await Promise.all(
        Array.from({ length: 30 }, () =>
            request("/bookings", { token: customer.token })
        )
    );

    for (const response of reads) {
        expectStatus(response, 200);
    }

    // Concurrent logins must also serialize without queue failures.
    const logins = await Promise.all(
        Array.from({ length: 10 }, () =>
            request("/users/login", {
                method: "POST",
                body: {
                    user_name: customer.username,
                    password: customer.password
                }
            })
        )
    );

    for (const response of logins) {
        expectStatus(response, 200);
        assert.equal(typeof response.body.token, "string");
    }
};

const passwordResetRevokesTokens = async () => {
    const customer = await createAccount();
    const provider = await createAccount("PROVIDER");
    const admin = await createAccount("ADMIN");
    const otherCustomer = await createAccount();
    const newPassword = "RevokedPassword123";

    // Every login carries the account's current token version.
    for (const account of [customer, provider, admin, otherCustomer]) {
        assert.equal(jwt.decode(account.token).token_version, 0);
        assert.equal(await readTokenVersion(account.id), 0);
    }

    expectStatus(
        await request("/users/profile", { token: customer.token }),
        200
    );
    expectStatus(
        await request("/provider/bookings", { token: provider.token }),
        200
    );
    expectStatus(
        await request("/admin/bookings", { token: admin.token }),
        200
    );

    const reset = await resetPassword(customer, "135790", newPassword);
    assert.equal(reset.status, 200);
    assert.equal(reset.body, "Password reset successfully");
    assert.equal(await readTokenVersion(customer.id), 1);

    // The customer's pre-reset token is rejected on every customer surface.
    for (const route of [
        "/users/profile",
        "/useraddress",
        "/bookings",
        "/notifications",
        "/reviews"
    ]) {
        expectUnauthorized(await request(route, { token: customer.token }));
    }

    // Partner, Admin and other-customer sessions are untouched.
    expectStatus(
        await request("/provider/bookings", { token: provider.token }),
        200
    );
    expectStatus(
        await request("/admin/bookings", { token: admin.token }),
        200
    );
    expectStatus(
        await request("/users/profile", { token: otherCustomer.token }),
        200
    );
    assert.equal(await readTokenVersion(provider.id), 0);
    assert.equal(await readTokenVersion(admin.id), 0);
    assert.equal(await readTokenVersion(otherCustomer.id), 0);

    // The old password no longer logs in; the new password issues a token
    // that is accepted immediately.
    const oldPasswordLogin = await request("/users/login", {
        method: "POST",
        body: {
            user_name: customer.username,
            password: customer.password
        }
    });
    assert.equal(oldPasswordLogin.status, 401);

    const newLogin = expectStatus(
        await request("/users/login", {
            method: "POST",
            body: {
                user_name: customer.username,
                password: newPassword
            }
        }),
        200
    );
    assert.equal(jwt.decode(newLogin.token).token_version, 1);
    expectStatus(
        await request("/users/profile", { token: newLogin.token }),
        200
    );

    // Partner and Admin resets revoke their tokens on their own surfaces.
    for (const [account, route, otp] of [
        [provider, "/provider/bookings", "246802"],
        [admin, "/admin/bookings", "357913"]
    ]) {
        const roleReset = await resetPassword(
            account,
            otp,
            "RolePassword123"
        );
        assert.equal(roleReset.status, 200);
        expectUnauthorized(await request(route, { token: account.token }));
        assert.equal(await readTokenVersion(account.id), 1);

        const relogin = expectStatus(
            await request("/users/login", {
                method: "POST",
                body: {
                    user_name: account.username,
                    password: "RolePassword123"
                }
            }),
            200
        );
        assert.equal(jwt.decode(relogin.token).token_version, 1);
        expectStatus(await request(route, { token: relogin.token }), 200);
    }

    // The unrelated customer's token still works after both role resets.
    expectStatus(
        await request("/users/profile", { token: otherCustomer.token }),
        200
    );
};

const tokenVersionClaimValidation = async () => {
    const customer = await createAccount();
    const secret = process.env.JWT_SECRET;

    // Tokens issued before token versioning are treated as version 0.
    const legacy = jwt.sign({ user_id: customer.id }, secret);
    expectStatus(
        await request("/users/profile", { token: legacy }),
        200
    );

    const explicitZero = jwt.sign(
        { user_id: customer.id, token_version: 0 },
        secret
    );
    expectStatus(
        await request("/users/profile", { token: explicitZero }),
        200
    );

    // Malformed versions are rejected rather than coerced.
    for (const tokenVersion of [
        "0",
        -1,
        1.5,
        null,
        Number.MAX_SAFE_INTEGER + 1
    ]) {
        const token = jwt.sign(
            { user_id: customer.id, token_version: tokenVersion },
            secret
        );
        expectUnauthorized(await request("/users/profile", { token }));
    }

    // A version the account has not reached is rejected.
    const future = jwt.sign(
        { user_id: customer.id, token_version: 1 },
        secret
    );
    expectUnauthorized(await request("/users/profile", { token: future }));

    // After a reset, version 0 tokens (legacy or explicit) are revoked while
    // version 1 tokens are accepted.
    const newPassword = "ClaimPassword123";
    assert.equal(
        (await resetPassword(customer, "135791", newPassword)).status,
        200
    );

    expectUnauthorized(await request("/users/profile", { token: legacy }));
    expectUnauthorized(
        await request("/users/profile", { token: explicitZero })
    );

    const current = jwt.sign(
        { user_id: customer.id, token_version: 1 },
        secret
    );
    expectStatus(
        await request("/users/profile", { token: current }),
        200
    );

    // A missing user_id remains rejected regardless of version.
    expectUnauthorized(
        await request("/users/profile", {
            token: jwt.sign({ token_version: 1 }, secret)
        })
    );
};

const resetRollbackPreservesTokens = async () => {
    const customer = await createAccount();
    const newPassword = "RollbackTokenPassword123";
    const otp = "864209";

    expectStatus(
        await request("/users/profile", { token: customer.token }),
        200
    );
    assert.equal(await readTokenVersion(customer.id), 0);

    await seedPasswordReset(customer.id, otp);

    await db.exec(`
        CREATE TRIGGER users_block_password_reset
        BEFORE UPDATE OF password ON users
        WHEN NEW.password <> OLD.password
        BEGIN
            SELECT RAISE(ABORT, 'forced password reset failure');
        END;
    `);

    let failed;

    try {
        failed = await request("/users/reset-password", {
            method: "POST",
            body: {
                email: customer.email,
                otp,
                newPassword
            }
        });
    } finally {
        await db.exec(
            "DROP TRIGGER IF EXISTS users_block_password_reset"
        );
    }

    assert.equal(failed.status, 500);
    assert.equal(await readTokenVersion(customer.id), 0);

    // The password and the token version rolled back together, so the
    // pre-reset token is still valid.
    expectStatus(
        await request("/users/profile", { token: customer.token }),
        200
    );
    expectStatus(
        await request("/users/login", {
            method: "POST",
            body: {
                user_name: customer.username,
                password: customer.password
            }
        }),
        200
    );

    // The OTP survived the rollback; the retry revokes the old token.
    assert.equal(
        (await resetPassword(customer, otp, newPassword)).status,
        200
    );
    assert.equal(await readTokenVersion(customer.id), 1);
    expectUnauthorized(
        await request("/users/profile", { token: customer.token })
    );
};

const concurrentLoginAndReset = async () => {
    const customer = await createAccount();
    const newPassword = "ConcurrentPassword123";
    const otp = "975310";

    await seedPasswordReset(customer.id, otp);

    const loginWithOldPassword = () =>
        request("/users/login", {
            method: "POST",
            body: {
                user_name: customer.username,
                password: customer.password
            }
        });

    const [reset, ...logins] = await Promise.all([
        request("/users/reset-password", {
            method: "POST",
            body: {
                email: customer.email,
                otp,
                newPassword
            }
        }),
        ...Array.from({ length: 8 }, loginWithOldPassword)
    ]);

    assert.equal(reset.status, 200);
    assert.equal(await readTokenVersion(customer.id), 1);

    // Logins racing the reset either complete before it (old-version token)
    // or observe the new password (401). None may fail with a server error.
    for (const login of logins) {
        assert.ok(
            login.status === 200 || login.status === 401,
            `concurrent login returned ${login.status}: ${JSON.stringify(login.body)}`
        );

        if (login.status !== 200) {
            continue;
        }

        const token = login.body.token;
        const version = jwt.decode(token).token_version;
        const profile = await request("/users/profile", { token });

        if (version === 0) {
            expectUnauthorized(profile);
        } else {
            assert.equal(version, 1);
            expectStatus(profile, 200);
        }
    }

    // Concurrent logins after the reset all receive accepted version 1
    // tokens through the FIFO queue.
    const freshLogins = await Promise.all(
        Array.from({ length: 10 }, () =>
            request("/users/login", {
                method: "POST",
                body: {
                    user_name: customer.username,
                    password: newPassword
                }
            })
        )
    );

    for (const login of freshLogins) {
        const body = expectStatus(login, 200);
        assert.equal(jwt.decode(body.token).token_version, 1);
        expectStatus(
            await request("/users/profile", { token: body.token }),
            200
        );
    }
};

const readCapturedEmails = () => {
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

const latestRegistrationOtp = (email) => {
    const messages = readCapturedEmails().filter(
        (message) =>
            message.to === email &&
            message.subject === "Homi - Verify your email address"
    );
    assert.ok(messages.length > 0, "expected a registration OTP email");
    const match = /verification code is (\d{6})/.exec(
        messages[messages.length - 1].text
    );
    assert.ok(match, "expected a six-digit registration OTP");
    return match[1];
};

const registerPendingAccount = async (label) => {
    accountSequence += 1;
    const username = `registration_${label}_${process.pid}_${accountSequence}`;
    const email = `${username}@example.test`;
    const password = "HomiTestPassword123";

    const response = await request("/users/register", {
        method: "POST",
        body: {
            name: `Registration ${label}`,
            user_name: username,
            email,
            password,
            phone: String(9000000000 + accountSequence)
        }
    });
    expectStatus(response, 201);

    const user = await db.get(
        `SELECT user_id, email_verified
           FROM users
          WHERE user_name = ?`,
        [username]
    );
    assert.ok(user, "registration should create a user");
    assert.equal(user.email_verified, 0);

    return { id: user.user_id, username, email, password };
};

const registrationEmailVerification = async () => {
    const exhausted = await registerPendingAccount("attempts");
    const firstOtp = latestRegistrationOtp(exhausted.email);
    const otpRecord = await db.get(
        `SELECT otp_hash, attempts, created_at, expires_at
           FROM registration_email_verifications
          WHERE user_id = ?`,
        [exhausted.id]
    );
    assert.equal(otpRecord.expires_at - otpRecord.created_at, 10 * 60 * 1000);
    assert.equal(otpRecord.attempts, 0);
    assert.match(otpRecord.otp_hash, /^[0-9a-f]{64}$/);
    assert.notEqual(otpRecord.otp_hash, firstOtp);
    assert.match(
        readCapturedEmails().find((message) => message.to === exhausted.email).text,
        /expires in 10 minutes/
    );

    const blockedLogin = await request("/users/login", {
        method: "POST",
        body: {
            user_name: exhausted.username,
            password: exhausted.password
        }
    });
    assert.equal(blockedLogin.status, 401);

    const wrongOtp = firstOtp === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 5; attempt += 1) {
        assert.equal(
            (await request("/users/register/verify", {
                method: "POST",
                body: { email: exhausted.email, otp: wrongOtp }
            })).status,
            400
        );
    }
    assert.equal(
        (await db.get(
            `SELECT attempts
               FROM registration_email_verifications
              WHERE user_id = ?`,
            [exhausted.id]
        )).attempts,
        5
    );
    assert.equal(
        (await request("/users/register/verify", {
            method: "POST",
            body: { email: exhausted.email, otp: firstOtp }
        })).status,
        400
    );

    const verified = await registerPendingAccount("verified");
    const oldOtp = latestRegistrationOtp(verified.email);
    assert.equal(
        (await request("/users/register/resend", {
            method: "POST",
            body: { email: verified.email }
        })).status,
        200
    );
    const newOtp = latestRegistrationOtp(verified.email);
    assert.notEqual(newOtp, oldOtp);

    assert.equal(
        (await request("/users/register/verify", {
            method: "POST",
            body: { email: verified.email, otp: oldOtp }
        })).status,
        400
    );

    const result = await request("/users/register/verify", {
        method: "POST",
        body: { email: verified.email, otp: newOtp }
    });
    expectStatus(result, 200);
    assert.equal(typeof result.body.token, "string");
    const claims = jwt.decode(result.body.token);
    assert.equal(claims.user_id, verified.id);
    assert.equal(claims.token_version, 0);
    assert.equal(typeof claims.exp, "number");
    assert.equal(
        (await db.get(
            "SELECT email_verified FROM users WHERE user_id = ?",
            [verified.id]
        )).email_verified,
        1
    );
    assert.equal(
        await db.get(
            "SELECT user_id FROM registration_email_verifications WHERE user_id = ?",
            [verified.id]
        ),
        undefined
    );
    expectStatus(
        await request("/users/profile", { token: result.body.token }),
        200
    );
    assert.equal(
        (await request("/users/register/verify", {
            method: "POST",
            body: { email: verified.email, otp: newOtp }
        })).status,
        400
    );

    const expired = await registerPendingAccount("expired");
    const expiredOtp = latestRegistrationOtp(expired.email);
    await db.run(
        `UPDATE registration_email_verifications
            SET created_at = ?, expires_at = ?
          WHERE user_id = ?`,
        [Date.now() - 10 * 60 * 1000 - 1, Date.now() - 1, expired.id]
    );
    assert.equal(
        (await request("/users/register/verify", {
            method: "POST",
            body: { email: expired.email, otp: expiredOtp }
        })).status,
        400
    );
    assert.equal(
        (await db.get(
            "SELECT email_verified FROM users WHERE user_id = ?",
            [expired.id]
        )).email_verified,
        0
    );

    const legacyUsername = `legacy_${process.pid}_${accountSequence}`;
    const legacyPassword = "LegacyPassword123";
    const legacyPasswordHash = await bcrypt.hash(legacyPassword, 10);
    await db.run(
        `INSERT INTO users (name, user_name, email, password, phone)
         VALUES (?, ?, ?, ?, ?)`,
        [
            "Existing verified account",
            legacyUsername,
            `${legacyUsername}@example.test`,
            legacyPasswordHash,
            String(9000000000 + accountSequence + 1)
        ]
    );
    const legacyUser = await db.get(
        "SELECT user_id, email_verified FROM users WHERE user_name = ?",
        [legacyUsername]
    );
    assert.equal(legacyUser.email_verified, 1);
    const legacyLogin = await request("/users/login", {
        method: "POST",
        body: { user_name: legacyUsername, password: legacyPassword }
    });
    expectStatus(legacyLogin, 200);
    assert.equal(typeof legacyLogin.body.token, "string");

    const genericResend = "If the account is pending verification, an OTP will be sent.";
    const unknownResend = await request("/users/register/resend", {
        method: "POST",
        body: { email: "unknown-registration@example.test" }
    });
    const verifiedResend = await request("/users/register/resend", {
        method: "POST",
        body: { email: legacyUsername + "@example.test" }
    });
    assert.equal(unknownResend.status, 200);
    assert.equal(verifiedResend.status, 200);
    assert.equal(unknownResend.body, genericResend);
    assert.equal(verifiedResend.body, genericResend);

    const concurrent = await registerPendingAccount("concurrent");
    const concurrentOtp = latestRegistrationOtp(concurrent.email);
    await db.exec(`
        CREATE TRIGGER reject_registration_verification
        BEFORE UPDATE OF email_verified ON users
        WHEN NEW.email_verified = 1
        BEGIN
            SELECT RAISE(ABORT, 'forced registration verification failure');
        END;
    `);
    const failedVerification = await request("/users/register/verify", {
        method: "POST",
        body: { email: concurrent.email, otp: concurrentOtp }
    });
    assert.equal(failedVerification.status, 500);
    assert.equal(
        (await db.get(
            "SELECT email_verified FROM users WHERE user_id = ?",
            [concurrent.id]
        )).email_verified,
        0
    );
    assert.ok(
        await db.get(
            "SELECT user_id FROM registration_email_verifications WHERE user_id = ?",
            [concurrent.id]
        )
    );
    await db.exec("DROP TRIGGER reject_registration_verification");

    const verifications = await Promise.all([
        request("/users/register/verify", {
            method: "POST",
            body: { email: concurrent.email, otp: concurrentOtp }
        }),
        request("/users/register/verify", {
            method: "POST",
            body: { email: concurrent.email, otp: concurrentOtp }
        })
    ]);
    assert.deepEqual(
        verifications.map((verification) => verification.status).sort(),
        [200, 400]
    );
};

const registrationResendRateLimit = async () => {
    const pending = await registerPendingAccount("rate");
    const firstResend = await request("/users/register/resend", {
        method: "POST",
        body: { email: pending.email.toUpperCase() }
    });
    assert.equal(firstResend.status, 200);

    const blockedResend = await request("/users/register/resend", {
        method: "POST",
        body: { email: pending.email }
    });
    assert.equal(blockedResend.status, 429);
    assert.ok(blockedResend.headers.get("retry-after"));
    assert.equal(
        readCapturedEmails().filter(
            (message) =>
                message.to === pending.email &&
                message.subject === "Homi - Verify your email address"
        ).length,
        2
    );
};

const scenarios = {
    "login-and-account-state": loginAndAccountState,
    "header-and-token-validation": headerAndTokenValidation,
    "role-matrix": roleMatrix,
    "ownership-and-concurrency": ownershipAndConcurrency,
    "password-reset-revokes-tokens": passwordResetRevokesTokens,
    "token-version-claims": tokenVersionClaimValidation,
    "reset-rollback-preserves-tokens": resetRollbackPreservesTokens,
    "concurrent-login-and-reset": concurrentLoginAndReset,
    "registration-email-verification": registrationEmailVerification,
    "registration-resend-rate-limit": registrationResendRateLimit
};

const run = async () => {
    const scenarioName = process.argv[2];
    const scenario = scenarios[scenarioName];
    if (!scenario) {
        throw new Error(`Unknown integration scenario: ${scenarioName}`);
    }

    db = await initializedb();
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    await scenario();
    console.log(`Integration scenario passed: ${scenarioName}`);
};

const closeServer = (instance) =>
    new Promise((resolve, reject) => {
        instance.close((error) => (error ? reject(error) : resolve()));
    });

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
            console.error(
                "Unable to close integration HTTP server:",
                error.message
            );
            process.exitCode = 1;
        }

        try {
            if (db) {
                await db.close();
            }
        } catch (error) {
            console.error(
                "Unable to close integration database:",
                error.message
            );
            process.exitCode = 1;
        }
    });
