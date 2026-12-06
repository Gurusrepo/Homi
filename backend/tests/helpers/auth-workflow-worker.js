const assert = require("node:assert/strict");
const path = require("node:path");
const jwt = require("jsonwebtoken");
const assertSafeDatabasePath = require("./database-path-safety");

const backendRoot = path.resolve(__dirname, "..", "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const databasePath = process.env.DATABASE_PATH;
const scenarioRoot = process.env.HOMI_SCENARIO_TEMP_ROOT;

if (!databasePath || !scenarioRoot || !process.env.JWT_SECRET) {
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
    const password = "HomiTestPassword123";

    const registration = await request("/users/register", {
        method: "POST",
        body: {
            name: `Auth ${role}`,
            user_name: username,
            email: `${username}@example.test`,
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

const scenarios = {
    "login-and-account-state": loginAndAccountState,
    "header-and-token-validation": headerAndTokenValidation,
    "role-matrix": roleMatrix,
    "ownership-and-concurrency": ownershipAndConcurrency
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
