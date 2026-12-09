const assert = require("node:assert/strict");
const path = require("node:path");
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
    const headers = {};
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

    return { status: response.status, body };
};

const expectStatus = (response, status) => {
    assert.equal(
        response.status,
        status,
        `Expected HTTP ${status}, received ${response.status}: ${JSON.stringify(response.body)}`
    );
    return response.body;
};

const createAccount = async (role = "CUSTOMER") => {
    accountSequence += 1;
    const username = `test_${process.pid}_${accountSequence}`;
    const password = "HomiTestPassword123";

    const registration = await request("/users/register", {
        method: "POST",
        body: {
            name: `Integration ${role}`,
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

    return { id: user.user_id, token: loginBody.token, username };
};

const createAddress = async (customer) => {
    const response = await request("/useraddress", {
        method: "POST",
        token: customer.token,
        body: {
            address_label: "Home",
            street: "1 Test Street",
            city: "Chennai",
            state: "Tamil Nadu",
            pincode: "600001",
            landmark: "Test fixture"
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
    const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const date = new Date(Date.UTC(
        Number(fields.year),
        Number(fields.month) - 1,
        Number(fields.day) + daysAhead
    ));

    return date.toISOString().slice(0, 10);
};

const createBooking = async (customer, route = "/bookings") => {
    const addressId = await createAddress(customer);
    const service = await db.get(
        "SELECT service_id FROM services WHERE is_active = 1 ORDER BY service_id LIMIT 1"
    );
    assert.ok(service, "initialized catalogue should contain an active service");

    const response = await request(route, {
        method: "POST",
        token: customer.token,
        body: {
            service_id: service.service_id,
            address_id: addressId,
            description: "Integration-test booking",
            preferred_date: futureDate(1),
            preferred_time: "10:00 AM"
        }
    });
    const body = expectStatus(response, 201);
    return body.booking.booking_id;
};

const assignBooking = async (bookingId, admin, provider) => {
    const response = await request(
        `/admin/bookings/${bookingId}/assign-provider`,
        {
            method: "PATCH",
            token: admin.token,
            body: { provider_id: provider.id }
        }
    );
    return response;
};

const customerApiAndOwnership = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();
    const provider = await createAccount("PROVIDER");
    const admin = await createAccount("ADMIN");

    expectStatus(await request("/bookings"), 401);
    expectStatus(await request("/bookings", { token: "invalid-token" }), 401);

    const bookingId = await createBooking(customer);
    expectStatus(await request("/bookings", { token: customer.token }), 200);
    expectStatus(await request("/api/bookings", { token: customer.token }), 200);
    expectStatus(
        await request(`/bookings/${bookingId}`, { token: customer.token }),
        200
    );
    expectStatus(
        await request(`/bookings/${bookingId}`, { token: otherCustomer.token }),
        404
    );

    const reschedule = await request(`/bookings/${bookingId}/reschedule`, {
        method: "PATCH",
        token: customer.token,
        body: {
            preferred_date: futureDate(2),
            preferred_time: "11:00 AM"
        }
    });
    expectStatus(reschedule, 200);

    expectStatus(
        await request("/provider/bookings", { token: provider.token }),
        200
    );
    expectStatus(
        await request("/admin/bookings", { token: provider.token }),
        403
    );
    expectStatus(
        await request("/provider/bookings", { token: admin.token }),
        403
    );
    expectStatus(await request("/admin/bookings", { token: admin.token }), 200);
};

const adminAssignment = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const inactiveProvider = await createAccount("PROVIDER");
    const bookingId = await createBooking(customer);

    await db.run(
        "UPDATE users SET is_active = 0 WHERE user_id = ?",
        [inactiveProvider.id]
    );
    expectStatus(
        await assignBooking(bookingId, admin, inactiveProvider),
        403
    );
    expectStatus(
        await request("/provider/bookings", { token: inactiveProvider.token }),
        401
    );
    expectStatus(
        await assignBooking(bookingId, admin, {
            id: customer.id,
            token: customer.token
        }),
        403
    );

    const assignment = expectStatus(
        await assignBooking(bookingId, admin, provider),
        200
    );
    assert.equal(assignment.booking.status, "PROVIDER_ASSIGNED");
    assert.equal(assignment.booking.provider_id, provider.id);
    expectStatus(await assignBooking(bookingId, admin, provider), 409);

    const history = await db.get(
        `SELECT action, provider_id
         FROM booking_assignment_history
         WHERE booking_id = ? AND action = 'ASSIGNED'`,
        [bookingId]
    );
    assert.deepEqual(history, { action: "ASSIGNED", provider_id: provider.id });
};

const providerConfirmationAndRejection = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const otherProvider = await createAccount("PROVIDER");
    const confirmBookingId = await createBooking(customer);

    expectStatus(
        await assignBooking(confirmBookingId, admin, provider),
        200
    );
    expectStatus(
        await request(`/provider/bookings/${confirmBookingId}/confirm`, {
            method: "PATCH",
            token: otherProvider.token
        }),
        404
    );

    const confirmation = await request(
        `/provider/bookings/${confirmBookingId}/confirm`,
        { method: "PATCH", token: provider.token }
    );
    const confirmedBody = expectStatus(confirmation, 200);
    assert.equal(confirmedBody.booking.status, "PROVIDER_CONFIRMED");
    expectStatus(
        await request(`/provider/bookings/${confirmBookingId}/confirm`, {
            method: "PATCH",
            token: provider.token
        }),
        409
    );

    const rejectedBookingId = await createBooking(customer);
    expectStatus(
        await assignBooking(rejectedBookingId, admin, provider),
        200
    );
    const rejection = await request(
        `/provider/bookings/${rejectedBookingId}/reject`,
        {
            method: "PATCH",
            token: provider.token,
            body: { reason: "Unable to take this booking" }
        }
    );
    const rejectedBody = expectStatus(rejection, 200);
    assert.equal(rejectedBody.booking.status, "BOOKING_REQUESTED");
    const rejectedBooking = await db.get(
        "SELECT status, provider_id FROM bookings WHERE booking_id = ?",
        [rejectedBookingId]
    );
    assert.deepEqual(rejectedBooking, {
        status: "BOOKING_REQUESTED",
        provider_id: null
    });
};

const estimateAndServiceLifecycle = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const bookingId = await createBooking(customer);

    expectStatus(await assignBooking(bookingId, admin, provider), 200);
    expectStatus(
        await request(`/provider/bookings/${bookingId}/confirm`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );

    const inspectionBody = expectStatus(
        await request(`/provider/bookings/${bookingId}/inspection`, {
            method: "PATCH",
            token: provider.token,
            body: {
                inspection_notes: "Inspection completed",
                findings: "Replacement part required",
                inspected_at: new Date().toISOString()
            }
        }),
        200
    );
    assert.equal(inspectionBody.booking.status, "INSPECTION");
    expectStatus(
        await request(`/provider/bookings/${bookingId}/inspection`, {
            method: "PATCH",
            token: provider.token,
            body: { inspection_notes: "Duplicate inspection" }
        }),
        409
    );

    const inspection = await db.get(
        "SELECT version FROM booking_inspections WHERE booking_id = ?",
        [bookingId]
    );
    assert.deepEqual(inspection, { version: 1 });

    const estimatePayload = {
        estimated_price: 450,
        final_price_proposed: 500,
        estimate_details: "Initial estimate"
    };
    const firstEstimate = expectStatus(
        await request(`/provider/bookings/${bookingId}/estimate`, {
            method: "PATCH",
            token: provider.token,
            body: estimatePayload
        }),
        200
    );
    assert.equal(firstEstimate.estimate.version, 1);
    expectStatus(
        await request(`/bookings/${bookingId}/estimate/approve`, {
            method: "PATCH",
            token: customer.token,
            body: { estimate_version: 99 }
        }),
        409
    );
    expectStatus(
        await request(`/bookings/${bookingId}/estimate/reject`, {
            method: "PATCH",
            token: customer.token,
            body: {
                estimate_version: 1,
                rejection_reason: "Please revise the estimate"
            }
        }),
        200
    );

    const secondEstimate = expectStatus(
        await request(`/provider/bookings/${bookingId}/estimate`, {
            method: "PATCH",
            token: provider.token,
            body: {
                estimated_price: 600,
                final_price_proposed: 650,
                estimate_details: "Revised estimate"
            }
        }),
        200
    );
    assert.equal(secondEstimate.estimate.version, 2);
    expectStatus(
        await request(`/bookings/${bookingId}/estimate/reject`, {
            method: "PATCH",
            token: customer.token,
            body: { estimate_version: 1 }
        }),
        409
    );

    const approval = expectStatus(
        await request(`/bookings/${bookingId}/estimate/approve`, {
            method: "PATCH",
            token: customer.token,
            body: { estimate_version: 2 }
        }),
        200
    );
    assert.equal(approval.booking.status, "CUSTOMER_APPROVED");
    assert.equal(approval.booking.estimated_price, 600);
    assert.equal(approval.booking.final_price, 650);

    expectStatus(
        await request(`/provider/bookings/${bookingId}/start`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );
    const completion = expectStatus(
        await request(`/provider/bookings/${bookingId}/complete`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );
    assert.equal(completion.booking.status, "COMPLETED");
    expectStatus(
        await request(`/provider/bookings/${bookingId}/complete`, {
            method: "PATCH",
            token: provider.token
        }),
        409
    );

    const estimates = expectStatus(
        await request(`/bookings/${bookingId}/estimates`, {
            token: customer.token
        }),
        200
    );
    assert.deepEqual(
        estimates.estimates.map(({ version, status }) => ({ version, status })),
        [
            { version: 1, status: "REJECTED" },
            { version: 2, status: "APPROVED" }
        ]
    );
};

const customerCancellationAndAdminReview = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();
    const admin = await createAccount("ADMIN");
    const bookingId = await createBooking(customer);

    expectStatus(
        await request(`/bookings/${bookingId}/cancel`, {
            method: "PATCH",
            token: otherCustomer.token,
            body: {
                reason_code: "OTHER",
                reason_details: "Not my booking"
            }
        }),
        404
    );

    const cancellation = expectStatus(
        await request(`/bookings/${bookingId}/cancel`, {
            method: "PATCH",
            token: customer.token,
            body: {
                reason_code: "CHANGE_OF_PLANS",
                reason_details: "Plans have changed"
            }
        }),
        200
    );
    assert.equal(cancellation.cancellation.current_status, "CANCELLED");
    assert.equal(cancellation.cancellation.review_status, "PENDING");

    const review = expectStatus(
        await request(`/admin/bookings/${bookingId}/review-cancellation`, {
            method: "PATCH",
            token: admin.token,
            body: {
                review_status: "JUSTIFIED",
                review_notes: "Reviewed by integration test"
            }
        }),
        200
    );
    assert.equal(review.cancellation.review_status, "JUSTIFIED");
    expectStatus(
        await request(`/admin/bookings/${bookingId}/review-cancellation`, {
            method: "PATCH",
            token: admin.token,
            body: { review_status: "UNJUSTIFIED" }
        }),
        409
    );
};

const concurrentConfirmation = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const bookingId = await createBooking(customer);
    expectStatus(await assignBooking(bookingId, admin, provider), 200);

    const path = `/provider/bookings/${bookingId}/confirm`;
    const responses = await Promise.all([
        request(path, { method: "PATCH", token: provider.token }),
        request(path, { method: "PATCH", token: provider.token })
    ]);

    assert.equal(
        responses.filter((response) => response.status === 200).length,
        1,
        JSON.stringify(responses)
    );
    assert.equal(
        responses.filter((response) => [409, 503].includes(response.status)).length,
        1,
        JSON.stringify(responses)
    );

    const statusHistoryCount = await db.get(
        `SELECT COUNT(*) AS count
         FROM booking_status_history
         WHERE booking_id = ?
           AND to_status = 'PROVIDER_CONFIRMED'
           AND changed_by_role = 'PROVIDER'`,
        [bookingId]
    );
    const assignmentHistoryCount = await db.get(
        `SELECT COUNT(*) AS count
         FROM booking_assignment_history
         WHERE booking_id = ? AND action = 'CONFIRMED'`,
        [bookingId]
    );
    const confirmationNotificationCount = await db.get(
        `SELECT COUNT(*) AS count
         FROM customer_notifications
         WHERE booking_id = ? AND type = 'PARTNER_CONFIRMED'`,
        [bookingId]
    );
    assert.equal(statusHistoryCount.count, 1);
    assert.equal(assignmentHistoryCount.count, 1);
    assert.equal(confirmationNotificationCount.count, 1);

    await db.exec("BEGIN IMMEDIATE;");
    await db.exec("COMMIT;");
};

const scenarios = {
    "customer-api-and-ownership": customerApiAndOwnership,
    "admin-assignment": adminAssignment,
    "provider-confirmation-and-rejection": providerConfirmationAndRejection,
    "estimate-and-service-lifecycle": estimateAndServiceLifecycle,
    "customer-cancellation-and-admin-review": customerCancellationAndAdminReview,
    "concurrent-confirmation": concurrentConfirmation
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
            console.error("Unable to close integration HTTP server:", error.message);
            process.exitCode = 1;
        }

        try {
            if (db) {
                await db.close();
            }
        } catch (error) {
            console.error("Unable to close integration database:", error.message);
            process.exitCode = 1;
        }
    });
