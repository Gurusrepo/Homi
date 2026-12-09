const assert = require("node:assert/strict");
const path = require("node:path");
const assertSafeDatabasePath = require("./database-path-safety");

const backendRoot = path.resolve(__dirname, "..", "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const databasePath = process.env.DATABASE_PATH;
const scenarioRoot = process.env.HOMI_SCENARIO_TEMP_ROOT;

if (!databasePath || !scenarioRoot || !process.env.JWT_SECRET) {
    throw new Error("Isolated review scenario environment is incomplete");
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
    const username = `review_${process.pid}_${accountSequence}`;
    const password = "HomiTestPassword123";

    expectStatus(
        await request("/users/register", {
            method: "POST",
            body: {
                name: `Review ${role}`,
                user_name: username,
                email: `${username}@example.test`,
                password,
                phone: String(9000000000 + accountSequence)
            }
        }),
        201
    );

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

    const login = expectStatus(
        await request("/users/login", {
            method: "POST",
            body: { user_name: username, password }
        }),
        200
    );

    return { id: user.user_id, token: login.token };
};

const createAddress = async (customer) => {
    const result = expectStatus(
        await request("/useraddress", {
            method: "POST",
            token: customer.token,
            body: {
                address_label: "Home",
                street: "1 Review Test Street",
                city: "Chennai",
                state: "Tamil Nadu",
                pincode: "600001",
                landmark: "Test fixture"
            }
        }),
        201
    );
    return result.address_id;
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
            description: "Review integration-test booking",
            preferred_date: futureDate(1),
            preferred_time: "10:00 AM"
        }
    });
    const body = expectStatus(response, 201);
    return body.booking.booking_id;
};

const assignBooking = async (bookingId, admin, provider) =>
    request(`/admin/bookings/${bookingId}/assign-provider`, {
        method: "PATCH",
        token: admin.token,
        body: { provider_id: provider.id }
    });

const completeBooking = async (bookingId) => {
    await db.run(
        `UPDATE bookings
         SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP
         WHERE booking_id = ?`,
        [bookingId]
    );
};

const createCompletedBooking = async (customer, admin, provider) => {
    const bookingId = await createBooking(customer);

    if (admin && provider) {
        expectStatus(await assignBooking(bookingId, admin, provider), 200);
    }

    await completeBooking(bookingId);
    return bookingId;
};

const submitReview = async (customer, body) =>
    request("/reviews", {
        method: "POST",
        token: customer.token,
        body
    });

const reviewSubmissionAndCustomerRead = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const bookingId = await createCompletedBooking(
        customer,
        admin,
        provider
    );

    const submission = expectStatus(
        await submitReview(customer, {
            booking_id: bookingId,
            rating: 5,
            comment: "  Excellent service  "
        }),
        201
    );

    assert.equal(submission.review.booking_id, bookingId);
    assert.equal(submission.review.rating, 5);
    assert.equal(submission.review.comment, "Excellent service");
    assert.equal(typeof submission.review.review_id, "number");
    assert.equal(typeof submission.review.service_name, "string");
    assert.equal(typeof submission.review.created_at, "string");

    const stored = await db.get(
        `SELECT customer_id, booking_id, rating, comment
         FROM booking_reviews
         WHERE review_id = ?`,
        [submission.review.review_id]
    );
    assert.deepEqual(stored, {
        customer_id: customer.id,
        booking_id: bookingId,
        rating: 5,
        comment: "Excellent service"
    });

    const list = expectStatus(
        await request("/reviews", { token: customer.token }),
        200
    );
    assert.equal(list.pagination.totalReviews, 1);
    assert.equal(list.pagination.totalPages, 1);
    assert.equal(list.reviews.length, 1);
    assert.equal(list.reviews[0].review_id, submission.review.review_id);

    const detail = expectStatus(
        await request(`/reviews/${submission.review.review_id}`, {
            token: customer.token
        }),
        200
    );
    assert.deepEqual(detail.review, submission.review);

    const proxyList = expectStatus(
        await request("/api/reviews", { token: customer.token }),
        200
    );
    assert.equal(proxyList.reviews.length, 1);

    expectStatus(
        await submitReview(customer, {
            booking_id: bookingId,
            rating: 4,
            comment: "Attempted customer override",
            customer_id: otherCustomer.id
        }),
        400
    );
};

const reviewValidationAndOwnership = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const completedBookingId = await createCompletedBooking(
        customer,
        admin,
        provider
    );
    const pendingBookingId = await createBooking(customer);
    const otherCompletedBookingId = await createCompletedBooking(
        otherCustomer,
        admin,
        provider
    );

    const invalidBodies = [
        { booking_id: completedBookingId, rating: 0, comment: "Too low" },
        { booking_id: completedBookingId, rating: 6, comment: "Too high" },
        { booking_id: completedBookingId, rating: 2.5, comment: "Fractional" },
        { booking_id: completedBookingId, rating: "5", comment: "String rating" },
        { booking_id: completedBookingId, rating: 5, comment: "" },
        { booking_id: completedBookingId, rating: 5, comment: "   " },
        {
            booking_id: completedBookingId,
            rating: 5,
            comment: "x".repeat(601)
        },
        { booking_id: completedBookingId, rating: 5 },
        { booking_id: completedBookingId, comment: "Missing rating" },
        { booking_id: String(completedBookingId), rating: 5, comment: "Bad ID" },
        {
            booking_id: completedBookingId,
            rating: 5,
            comment: "Unexpected field",
            customer_id: otherCustomer.id
        }
    ];

    for (const body of invalidBodies) {
        expectStatus(await submitReview(customer, body), 400);
    }

    expectStatus(
        await submitReview(customer, {
            booking_id: pendingBookingId,
            rating: 5,
            comment: "Not completed yet"
        }),
        409
    );

    expectStatus(
        await submitReview(customer, {
            booking_id: otherCompletedBookingId,
            rating: 5,
            comment: "Another customer booking"
        }),
        404
    );

    expectStatus(
        await submitReview(customer, {
            booking_id: 999999,
            rating: 5,
            comment: "Unknown booking"
        }),
        404
    );

    const accepted = expectStatus(
        await submitReview(customer, {
            booking_id: completedBookingId,
            rating: 4,
            comment: "Valid review"
        }),
        201
    );
    assert.equal(accepted.review.booking_id, completedBookingId);

    expectStatus(
        await submitReview(customer, {
            booking_id: completedBookingId,
            rating: 3,
            comment: "Duplicate review"
        }),
        409
    );

    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM booking_reviews WHERE booking_id = ?",
            [completedBookingId]
        )).count,
        1
    );

    const boundaryBookingId = await createCompletedBooking(
        customer,
        admin,
        provider
    );
    expectStatus(
        await submitReview(customer, {
            booking_id: boundaryBookingId,
            rating: 5,
            comment: "z".repeat(600)
        }),
        201
    );
};

const reviewRoleIsolation = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const customerBookingId = await createCompletedBooking(
        customer,
        admin,
        provider
    );
    const otherBookingId = await createCompletedBooking(
        otherCustomer,
        admin,
        provider
    );

    const customerReview = expectStatus(
        await submitReview(customer, {
            booking_id: customerBookingId,
            rating: 5,
            comment: "Customer review"
        }),
        201
    ).review;
    const otherReview = expectStatus(
        await submitReview(otherCustomer, {
            booking_id: otherBookingId,
            rating: 3,
            comment: "Other customer review"
        }),
        201
    ).review;

    const customerList = expectStatus(
        await request("/reviews", { token: customer.token }),
        200
    );
    assert.equal(customerList.pagination.totalReviews, 1);
    assert.deepEqual(
        customerList.reviews.map(({ review_id }) => review_id),
        [customerReview.review_id]
    );

    const otherList = expectStatus(
        await request("/reviews", { token: otherCustomer.token }),
        200
    );
    assert.equal(otherList.pagination.totalReviews, 1);
    assert.deepEqual(
        otherList.reviews.map(({ review_id }) => review_id),
        [otherReview.review_id]
    );

    expectStatus(
        await request(`/reviews/${customerReview.review_id}`, {
            token: otherCustomer.token
        }),
        404
    );
    expectStatus(
        await request("/reviews/999999", { token: customer.token }),
        404
    );

    expectStatus(await request("/reviews"), 401);
    expectStatus(
        await request("/reviews", {
            method: "POST",
            body: {
                booking_id: customerBookingId,
                rating: 5,
                comment: "No token"
            }
        }),
        401
    );
    expectStatus(await request("/provider/reviews"), 401);
    expectStatus(
        await request("/reviews", { token: "invalid-token" }),
        401
    );

    expectStatus(
        await request("/reviews", { token: provider.token }),
        403
    );
    expectStatus(
        await request("/provider/reviews", { token: customer.token }),
        403
    );
    expectStatus(
        await request("/reviews", { token: admin.token }),
        403
    );
    expectStatus(
        await request("/reviews", {
            method: "POST",
            token: provider.token,
            body: {
                booking_id: customerBookingId,
                rating: 5,
                comment: "Partner cannot submit"
            }
        }),
        403
    );
};

const partnerReviewAccess = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const otherProvider = await createAccount("PROVIDER");
    const providerBookingId = await createCompletedBooking(
        customer,
        admin,
        provider
    );
    const otherProviderBookingId = await createCompletedBooking(
        customer,
        admin,
        otherProvider
    );

    const providerReview = expectStatus(
        await submitReview(customer, {
            booking_id: providerBookingId,
            rating: 5,
            comment: "Review for first partner"
        }),
        201
    ).review;
    const otherProviderReview = expectStatus(
        await submitReview(customer, {
            booking_id: otherProviderBookingId,
            rating: 4,
            comment: "Review for second partner"
        }),
        201
    ).review;

    const providerList = expectStatus(
        await request("/provider/reviews", { token: provider.token }),
        200
    );
    assert.equal(providerList.pagination.totalReviews, 1);
    assert.deepEqual(
        providerList.reviews.map(({ review_id }) => review_id),
        [providerReview.review_id]
    );

    const otherProviderList = expectStatus(
        await request("/provider/reviews", { token: otherProvider.token }),
        200
    );
    assert.equal(otherProviderList.pagination.totalReviews, 1);
    assert.deepEqual(
        otherProviderList.reviews.map(({ review_id }) => review_id),
        [otherProviderReview.review_id]
    );

    expectStatus(
        await request(`/provider/reviews/${providerReview.review_id}`, {
            token: provider.token
        }),
        200
    );
    expectStatus(
        await request(`/provider/reviews/${otherProviderReview.review_id}`, {
            token: provider.token
        }),
        404
    );
    expectStatus(
        await request(`/provider/reviews/${providerReview.review_id}`, {
            token: otherProvider.token
        }),
        404
    );
    expectStatus(
        await request("/provider/reviews/999999", { token: provider.token }),
        404
    );

    expectStatus(
        await request("/provider/reviews", {
            method: "POST",
            token: provider.token,
            body: {
                booking_id: providerBookingId,
                rating: 5,
                comment: "Partner cannot create"
            }
        }),
        404
    );
    expectStatus(
        await request(`/provider/reviews/${providerReview.review_id}`, {
            method: "PATCH",
            token: provider.token,
            body: { rating: 1 }
        }),
        404
    );
    expectStatus(
        await request(`/provider/reviews/${providerReview.review_id}`, {
            method: "DELETE",
            token: provider.token
        }),
        404
    );
};

const scenarios = {
    "review-submission-and-customer-read": reviewSubmissionAndCustomerRead,
    "review-validation-and-ownership": reviewValidationAndOwnership,
    "review-role-isolation": reviewRoleIsolation,
    "partner-review-access": partnerReviewAccess
};

const run = async () => {
    const scenarioName = process.argv[2];
    const scenario = scenarios[scenarioName];
    if (!scenario) {
        throw new Error(`Unknown review integration scenario: ${scenarioName}`);
    }

    db = await initializedb();
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    await scenario();
    console.log(`Review integration scenario passed: ${scenarioName}`);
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
                "Unable to close review integration HTTP server:",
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
                "Unable to close review integration database:",
                error.message
            );
            process.exitCode = 1;
        }
    });
