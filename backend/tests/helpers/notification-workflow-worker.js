const assert = require("node:assert/strict");
const path = require("node:path");
const assertSafeDatabasePath = require("./database-path-safety");

const backendRoot = path.resolve(__dirname, "..", "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const databasePath = process.env.DATABASE_PATH;
const scenarioRoot = process.env.HOMI_SCENARIO_TEMP_ROOT;

if (!databasePath || !scenarioRoot || !process.env.JWT_SECRET) {
    throw new Error("Isolated notification scenario environment is incomplete");
}

assertSafeDatabasePath(databasePath, scenarioRoot, realDatabasePath);

const initializedb = require("../../database/database");
const createCustomerNotification = require("../../services/customerNotificationService");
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
    const username = `notify_${process.pid}_${accountSequence}`;
    const password = "HomiTestPassword123";

    expectStatus(
        await request("/users/register", {
            method: "POST",
            body: {
                name: `Notification ${role}`,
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
                street: "1 Notification Test Street",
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
    const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const date = new Date(Date.UTC(
        Number(fields.year),
        Number(fields.month) - 1,
        Number(fields.day) + daysAhead
    ));

    return date.toISOString().slice(0, 10);
};

const createBooking = async (customer, daysAhead = 1) => {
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
            description: "Notification integration-test booking",
            preferred_date: futureDate(daysAhead),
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

const notificationCount = async (customerId) => {
    const result = await db.get(
        "SELECT COUNT(*) AS count FROM customer_notifications WHERE customer_id = ?",
        [customerId]
    );
    return result.count;
};

const notificationTypeCount = async (bookingId, type) => {
    const result = await db.get(
        `SELECT COUNT(*) AS count FROM customer_notifications
         WHERE booking_id = ? AND type = ?`,
        [bookingId, type]
    );
    return result.count;
};

const statusHistoryCount = async (bookingId, toStatus) => {
    const result = await db.get(
        `SELECT COUNT(*) AS count FROM booking_status_history
         WHERE booking_id = ? AND to_status = ?
           AND changed_by_role = 'PROVIDER'`,
        [bookingId, toStatus]
    );
    return result.count;
};

const assignmentHistoryCount = async (bookingId, action) => {
    const result = await db.get(
        `SELECT COUNT(*) AS count FROM booking_assignment_history
         WHERE booking_id = ? AND action = ?`,
        [bookingId, action]
    );
    return result.count;
};

const rejectNotificationWrites = async () => {
    await db.exec(`
        CREATE TRIGGER reject_notification_insert
        BEFORE INSERT ON customer_notifications
        BEGIN
            SELECT RAISE(ABORT, 'forced notification insertion failure');
        END;
    `);
};

const allowNotificationWrites = async () => {
    await db.exec("DROP TRIGGER reject_notification_insert;");
};

const assertSourceKey = async (customerId, bookingId, type, sourceType, sourceId) => {
    const notification = await db.get(
        `SELECT event_key FROM customer_notifications
         WHERE customer_id = ? AND booking_id = ? AND type = ?`,
        [customerId, bookingId, type]
    );
    assert.ok(notification, `${type} notification should exist`);
    assert.equal(
        notification.event_key,
        `${sourceType}:${sourceId}:${type}`
    );
};

const notificationWorkflow = async () => {
    const customer = await createAccount();
    const otherCustomer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");

    expectStatus(await request("/notifications"), 401);
    expectStatus(await request("/notifications", { token: provider.token }), 403);
    expectStatus(await request("/notifications", { token: admin.token }), 403);

    const completedBookingId = await createBooking(customer);
    expectStatus(
        await assignBooking(completedBookingId, admin, provider),
        200
    );
    expectStatus(
        await request(`/provider/bookings/${completedBookingId}/confirm`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );

    const confirmationHistory = await db.get(
        `SELECT history_id FROM booking_status_history
         WHERE booking_id = ? AND to_status = 'PROVIDER_CONFIRMED'`,
        [completedBookingId]
    );
    const confirmedNotification = await db.get(
        `SELECT event_key FROM customer_notifications
         WHERE customer_id = ? AND type = 'PARTNER_CONFIRMED'`,
        [customer.id]
    );
    assert.equal(
        confirmedNotification.event_key,
        `booking_status_history:${confirmationHistory.history_id}:PARTNER_CONFIRMED`
    );

    const confirmRetryCount = await notificationCount(customer.id);
    expectStatus(
        await request(`/provider/bookings/${completedBookingId}/confirm`, {
            method: "PATCH",
            token: provider.token
        }),
        409
    );
    assert.equal(await notificationCount(customer.id), confirmRetryCount);

    const inspection = expectStatus(
        await request(`/provider/bookings/${completedBookingId}/inspection`, {
            method: "PATCH",
            token: provider.token,
            body: {
                inspection_notes: "Inspection completed",
                findings: "No further issues",
                inspected_at: new Date().toISOString()
            }
        }),
        200
    );
    assert.equal(inspection.booking.status, "INSPECTION");

    const estimate = expectStatus(
        await request(`/provider/bookings/${completedBookingId}/estimate`, {
            method: "PATCH",
            token: provider.token,
            body: {
                estimated_price: 450,
                final_price_proposed: 500,
                estimate_details: "Initial estimate"
            }
        }),
        200
    );
    assert.equal(estimate.estimate.version, 1);

    const beforeCustomerReject = await notificationCount(customer.id);
    expectStatus(
        await request(`/bookings/${completedBookingId}/estimate/reject`, {
            method: "PATCH",
            token: customer.token,
            body: {
                estimate_version: 1,
                rejection_reason: "Please revise"
            }
        }),
        200
    );
    assert.equal(await notificationCount(customer.id), beforeCustomerReject);

    const revision = expectStatus(
        await request(`/provider/bookings/${completedBookingId}/estimate`, {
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
    assert.equal(revision.estimate.version, 2);

    const beforeCustomerApproval = await notificationCount(customer.id);
    expectStatus(
        await request(`/bookings/${completedBookingId}/estimate/approve`, {
            method: "PATCH",
            token: customer.token,
            body: { estimate_version: 2 }
        }),
        200
    );
    assert.equal(await notificationCount(customer.id), beforeCustomerApproval);

    expectStatus(
        await request(`/provider/bookings/${completedBookingId}/start`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );
    expectStatus(
        await request(`/provider/bookings/${completedBookingId}/complete`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );

    const rejectedBookingId = await createBooking(customer);
    expectStatus(
        await assignBooking(rejectedBookingId, admin, provider),
        200
    );
    expectStatus(
        await request(`/provider/bookings/${rejectedBookingId}/reject`, {
            method: "PATCH",
            token: provider.token,
            body: { reason: "Partner unavailable" }
        }),
        200
    );

    const cancelledBookingId = await createBooking(customer);
    expectStatus(
        await request(`/bookings/${cancelledBookingId}/cancel`, {
            method: "PATCH",
            token: customer.token,
            body: {
                reason_code: "CHANGE_OF_PLANS",
                reason_details: "Plans changed"
            }
        }),
        200
    );

    const rescheduledBookingId = await createBooking(customer);
    expectStatus(
        await request(`/bookings/${rescheduledBookingId}/reschedule`, {
            method: "PATCH",
            token: customer.token,
            body: {
                preferred_date: futureDate(3),
                preferred_time: "11:00 AM"
            }
        }),
        200
    );

    for (const bookingId of [
        completedBookingId,
        rejectedBookingId,
        cancelledBookingId,
        rescheduledBookingId
    ]) {
        await assertSourceKey(
            customer.id,
            bookingId,
            "BOOKING_CREATED",
            "bookings",
            bookingId
        );
    }

    const assignedHistory = await db.get(
        `SELECT assignment_id FROM booking_assignment_history
         WHERE booking_id = ? AND action = 'ASSIGNED'`,
        [completedBookingId]
    );
    await assertSourceKey(
        customer.id,
        completedBookingId,
        "PARTNER_ASSIGNED",
        "booking_assignment_history",
        assignedHistory.assignment_id
    );
    await assertSourceKey(
        customer.id,
        completedBookingId,
        "PARTNER_CONFIRMED",
        "booking_status_history",
        confirmationHistory.history_id
    );

    const inspectionRecord = await db.get(
        "SELECT inspection_id FROM booking_inspections WHERE booking_id = ?",
        [completedBookingId]
    );
    await assertSourceKey(
        customer.id,
        completedBookingId,
        "INSPECTION_COMPLETED",
        "booking_inspections",
        inspectionRecord.inspection_id
    );

    const estimateRecords = await db.all(
        `SELECT estimate_id, version FROM booking_estimates
         WHERE booking_id = ? ORDER BY version`,
        [completedBookingId]
    );
    await assertSourceKey(
        customer.id,
        completedBookingId,
        "ESTIMATE_SUBMITTED",
        "booking_estimates",
        estimateRecords[0].estimate_id
    );
    await assertSourceKey(
        customer.id,
        completedBookingId,
        "ESTIMATE_REVISED",
        "booking_estimates",
        estimateRecords[1].estimate_id
    );

    for (const [type, status] of [
        ["SERVICE_STARTED", "SERVICE_IN_PROGRESS"],
        ["SERVICE_COMPLETED", "COMPLETED"]
    ]) {
        const statusHistory = await db.get(
            `SELECT history_id FROM booking_status_history
             WHERE booking_id = ? AND to_status = ?`,
            [completedBookingId, status]
        );
        await assertSourceKey(
            customer.id,
            completedBookingId,
            type,
            "booking_status_history",
            statusHistory.history_id
        );
    }

    const rejectedHistory = await db.get(
        `SELECT history_id FROM booking_status_history
         WHERE booking_id = ? AND to_status = 'BOOKING_REQUESTED'
           AND changed_by_role = 'PROVIDER'`,
        [rejectedBookingId]
    );
    await assertSourceKey(
        customer.id,
        rejectedBookingId,
        "PARTNER_REJECTED",
        "booking_status_history",
        rejectedHistory.history_id
    );

    const cancellation = await db.get(
        "SELECT cancellation_id FROM customer_booking_cancellations WHERE booking_id = ?",
        [cancelledBookingId]
    );
    await assertSourceKey(
        customer.id,
        cancelledBookingId,
        "BOOKING_CANCELLED",
        "customer_booking_cancellations",
        cancellation.cancellation_id
    );

    const reschedule = await db.get(
        "SELECT reschedule_id FROM booking_reschedule_history WHERE booking_id = ?",
        [rescheduledBookingId]
    );
    await assertSourceKey(
        customer.id,
        rescheduledBookingId,
        "BOOKING_RESCHEDULED",
        "booking_reschedule_history",
        reschedule.reschedule_id
    );

    const expectedTypes = [
        "BOOKING_CREATED",
        "PARTNER_ASSIGNED",
        "PARTNER_CONFIRMED",
        "INSPECTION_COMPLETED",
        "ESTIMATE_SUBMITTED",
        "ESTIMATE_REVISED",
        "SERVICE_STARTED",
        "SERVICE_COMPLETED",
        "BOOKING_CREATED",
        "PARTNER_ASSIGNED",
        "PARTNER_REJECTED",
        "BOOKING_CREATED",
        "BOOKING_CANCELLED",
        "BOOKING_CREATED",
        "BOOKING_RESCHEDULED"
    ].sort();

    const allRows = await db.all(
        `SELECT notification_id, type, booking_id
         FROM customer_notifications
         WHERE customer_id = ?`,
        [customer.id]
    );
    assert.deepEqual(allRows.map(({ type }) => type).sort(), expectedTypes);
    assert.equal(
        allRows.some(({ type }) =>
            ["ESTIMATE_APPROVED", "ESTIMATE_REJECTED"].includes(type)
        ),
        false
    );

    const sourceHistory = await db.get(
        `SELECT history_id FROM booking_status_history
         WHERE booking_id = ? AND to_status = 'PROVIDER_CONFIRMED'`,
        [completedBookingId]
    );
    const existingConfirmation = await db.get(
        `SELECT event_key FROM customer_notifications
         WHERE customer_id = ? AND type = 'PARTNER_CONFIRMED'`,
        [customer.id]
    );
    await db.exec("BEGIN IMMEDIATE;");
    await createCustomerNotification(db, {
        customerId: customer.id,
        type: "PARTNER_CONFIRMED",
        title: "Partner confirmed",
        message: `Your Partner confirmed booking #${completedBookingId}.`,
        bookingId: completedBookingId,
        sourceType: "booking_status_history",
        sourceId: sourceHistory.history_id
    });
    await db.exec("COMMIT;");
    assert.deepEqual(
        await db.get(
            `SELECT event_key FROM customer_notifications
             WHERE customer_id = ? AND type = 'PARTNER_CONFIRMED'`,
            [customer.id]
        ),
        existingConfirmation
    );

    const firstPage = expectStatus(
        await request("/notifications?page=1&limit=4", {
            token: customer.token
        }),
        200
    );
    const secondPage = expectStatus(
        await request("/notifications?page=2&limit=4", {
            token: customer.token
        }),
        200
    );
    assert.equal(firstPage.pagination.totalNotifications, expectedTypes.length);
    assert.equal(firstPage.notifications.length, 4);
    assert.equal(secondPage.notifications.length, 4);
    const orderedPage = expectStatus(
        await request("/notifications?page=1&limit=50", {
            token: customer.token
        }),
        200
    );
    for (let index = 1; index < orderedPage.notifications.length; index += 1) {
        const previous = orderedPage.notifications[index - 1];
        const current = orderedPage.notifications[index];
        assert.ok(
            previous.created_at > current.created_at ||
            (previous.created_at === current.created_at &&
                previous.notification_id > current.notification_id)
        );
    }
    assert.equal(
        firstPage.notifications.some(({ notification_id }) =>
            secondPage.notifications.some(
                (notification) => notification.notification_id === notification_id
            )
        ),
        false
    );
    expectStatus(
        await request("/notifications?page=1&limit=51", {
            token: customer.token
        }),
        400
    );

    const otherNotifications = expectStatus(
        await request("/notifications", { token: otherCustomer.token }),
        200
    );
    assert.equal(otherNotifications.pagination.totalNotifications, 0);
    expectStatus(
        await request(
            `/notifications/${firstPage.notifications[0].notification_id}/read`,
            { method: "PATCH", token: otherCustomer.token }
        ),
        404
    );

    const beforeRead = expectStatus(
        await request("/notifications/unread-count", { token: customer.token }),
        200
    ).unread_count;
    assert.equal(beforeRead, expectedTypes.length);

    const notificationId = firstPage.notifications[0].notification_id;
    const read = expectStatus(
        await request(`/notifications/${notificationId}/read`, {
            method: "PATCH",
            token: customer.token
        }),
        200
    );
    assert.equal(read.notification.is_read, 1);
    const readAt = read.notification.read_at;
    const repeatedRead = expectStatus(
        await request(`/notifications/${notificationId}/read`, {
            method: "PATCH",
            token: customer.token
        }),
        200
    );
    assert.equal(repeatedRead.notification.read_at, readAt);

    const unreadPage = expectStatus(
        await request("/notifications?unread_only=true", {
            token: customer.token
        }),
        200
    );
    assert.equal(
        unreadPage.pagination.totalNotifications,
        expectedTypes.length - 1
    );

    const readAll = expectStatus(
        await request("/notifications/read-all", {
            method: "PATCH",
            token: customer.token
        }),
        200
    );
    assert.equal(readAll.updated_count, expectedTypes.length - 1);
    assert.equal(
        expectStatus(
            await request("/notifications/unread-count", {
                token: customer.token
            }),
            200
        ).unread_count,
        0
    );
    assert.equal(
        expectStatus(
            await request("/notifications/read-all", {
                method: "PATCH",
                token: customer.token
            }),
            200
        ).updated_count,
        0
    );
};

const notificationRollback = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");
    const service = await db.get(
        "SELECT service_id FROM services WHERE is_active = 1 ORDER BY service_id LIMIT 1"
    );
    const addressId = await createAddress(customer);

    await db.exec(`
        CREATE TRIGGER reject_notification_insert
        BEFORE INSERT ON customer_notifications
        BEGIN
            SELECT RAISE(ABORT, 'forced notification insertion failure');
        END;
    `);

    expectStatus(
        await request("/bookings", {
            method: "POST",
            token: customer.token,
            body: {
                service_id: service.service_id,
                address_id: addressId,
                description: "Notification rollback test",
                preferred_date: futureDate(1),
                preferred_time: "10:00 AM"
            }
        }),
        500
    );
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM bookings WHERE user_id = ?",
            [customer.id]
        )).count,
        0
    );
    assert.equal(await notificationCount(customer.id), 0);

    await db.exec("DROP TRIGGER reject_notification_insert;");
    const bookingId = await createBooking(customer);
    const originalBooking = await db.get(
        `SELECT preferred_date, preferred_time, status
         FROM bookings WHERE booking_id = ?`,
        [bookingId]
    );
    const originalNotifications = await notificationCount(customer.id);

    await db.exec(`
        CREATE TRIGGER reject_notification_insert
        BEFORE INSERT ON customer_notifications
        BEGIN
            SELECT RAISE(ABORT, 'forced notification insertion failure');
        END;
    `);

    expectStatus(
        await request(`/bookings/${bookingId}/reschedule`, {
            method: "PATCH",
            token: customer.token,
            body: {
                preferred_date: futureDate(4),
                preferred_time: "11:00 AM"
            }
        }),
        500
    );
    assert.deepEqual(
        await db.get(
            `SELECT preferred_date, preferred_time, status
             FROM bookings WHERE booking_id = ?`,
            [bookingId]
        ),
        originalBooking
    );
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM booking_reschedule_history WHERE booking_id = ?",
            [bookingId]
        )).count,
        0
    );
    assert.equal(await notificationCount(customer.id), originalNotifications);

    expectStatus(await assignBooking(bookingId, admin, provider), 500);
    assert.deepEqual(
        await db.get(
            "SELECT status, provider_id FROM bookings WHERE booking_id = ?",
            [bookingId]
        ),
        { status: "BOOKING_REQUESTED", provider_id: null }
    );
    assert.equal(
        (await db.get(
            `SELECT COUNT(*) AS count FROM booking_assignment_history
             WHERE booking_id = ?`,
            [bookingId]
        )).count,
        0
    );
    assert.equal(await notificationCount(customer.id), originalNotifications);
};

const providerNotificationRollback = async () => {
    const customer = await createAccount();
    const admin = await createAccount("ADMIN");
    const provider = await createAccount("PROVIDER");

    const confirmationBookingId = await createBooking(customer);
    expectStatus(
        await assignBooking(confirmationBookingId, admin, provider),
        200
    );

    await rejectNotificationWrites();
    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/confirm`, {
            method: "PATCH",
            token: provider.token
        }),
        500
    );
    assert.equal(
        (await db.get(
            "SELECT status FROM bookings WHERE booking_id = ?",
            [confirmationBookingId]
        )).status,
        "PROVIDER_ASSIGNED"
    );
    assert.equal(await statusHistoryCount(confirmationBookingId, "PROVIDER_CONFIRMED"), 0);
    assert.equal(await assignmentHistoryCount(confirmationBookingId, "CONFIRMED"), 0);
    assert.equal(
        await notificationTypeCount(confirmationBookingId, "PARTNER_CONFIRMED"),
        0
    );
    await allowNotificationWrites();

    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/confirm`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );

    const rejectionBookingId = await createBooking(customer);
    expectStatus(
        await assignBooking(rejectionBookingId, admin, provider),
        200
    );
    await rejectNotificationWrites();
    expectStatus(
        await request(`/provider/bookings/${rejectionBookingId}/reject`, {
            method: "PATCH",
            token: provider.token,
            body: { reason: "Provider unavailable" }
        }),
        500
    );
    assert.deepEqual(
        await db.get(
            "SELECT status, provider_id FROM bookings WHERE booking_id = ?",
            [rejectionBookingId]
        ),
        { status: "PROVIDER_ASSIGNED", provider_id: provider.id }
    );
    assert.equal(await statusHistoryCount(rejectionBookingId, "BOOKING_REQUESTED"), 0);
    assert.equal(await assignmentHistoryCount(rejectionBookingId, "REJECTED"), 0);
    assert.equal(
        await notificationTypeCount(rejectionBookingId, "PARTNER_REJECTED"),
        0
    );
    await allowNotificationWrites();

    await rejectNotificationWrites();
    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/inspection`, {
            method: "PATCH",
            token: provider.token,
            body: {
                inspection_notes: "Inspection completed",
                findings: "No further issues",
                inspected_at: new Date().toISOString()
            }
        }),
        500
    );
    assert.equal(
        (await db.get(
            "SELECT status FROM bookings WHERE booking_id = ?",
            [confirmationBookingId]
        )).status,
        "PROVIDER_CONFIRMED"
    );
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM booking_inspections WHERE booking_id = ?",
            [confirmationBookingId]
        )).count,
        0
    );
    assert.equal(await statusHistoryCount(confirmationBookingId, "INSPECTION"), 0);
    assert.equal(
        await notificationTypeCount(confirmationBookingId, "INSPECTION_COMPLETED"),
        0
    );
    await allowNotificationWrites();

    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/inspection`, {
            method: "PATCH",
            token: provider.token,
            body: {
                inspection_notes: "Inspection completed",
                findings: "No further issues",
                inspected_at: new Date().toISOString()
            }
        }),
        200
    );

    const estimateBody = {
        estimated_price: 450,
        final_price_proposed: 500,
        estimate_details: "Initial estimate"
    };
    await rejectNotificationWrites();
    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/estimate`, {
            method: "PATCH",
            token: provider.token,
            body: estimateBody
        }),
        500
    );
    assert.equal(
        (await db.get(
            "SELECT status FROM bookings WHERE booking_id = ?",
            [confirmationBookingId]
        )).status,
        "INSPECTION"
    );
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM booking_estimates WHERE booking_id = ?",
            [confirmationBookingId]
        )).count,
        0
    );
    assert.equal(await statusHistoryCount(confirmationBookingId, "ESTIMATE_SUBMITTED"), 0);
    assert.equal(
        await notificationTypeCount(confirmationBookingId, "ESTIMATE_SUBMITTED"),
        0
    );
    await allowNotificationWrites();

    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/estimate`, {
            method: "PATCH",
            token: provider.token,
            body: estimateBody
        }),
        200
    );
    expectStatus(
        await request(`/bookings/${confirmationBookingId}/estimate/approve`, {
            method: "PATCH",
            token: customer.token,
            body: { estimate_version: 1 }
        }),
        200
    );

    await rejectNotificationWrites();
    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/start`, {
            method: "PATCH",
            token: provider.token
        }),
        500
    );
    assert.equal(
        (await db.get(
            "SELECT status FROM bookings WHERE booking_id = ?",
            [confirmationBookingId]
        )).status,
        "CUSTOMER_APPROVED"
    );
    assert.equal(
        await statusHistoryCount(confirmationBookingId, "SERVICE_IN_PROGRESS"),
        0
    );
    assert.equal(
        await notificationTypeCount(confirmationBookingId, "SERVICE_STARTED"),
        0
    );
    await allowNotificationWrites();

    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/start`, {
            method: "PATCH",
            token: provider.token
        }),
        200
    );

    await rejectNotificationWrites();
    expectStatus(
        await request(`/provider/bookings/${confirmationBookingId}/complete`, {
            method: "PATCH",
            token: provider.token
        }),
        500
    );
    assert.equal(
        (await db.get(
            "SELECT status FROM bookings WHERE booking_id = ?",
            [confirmationBookingId]
        )).status,
        "SERVICE_IN_PROGRESS"
    );
    assert.equal(await statusHistoryCount(confirmationBookingId, "COMPLETED"), 0);
    assert.equal(
        await notificationTypeCount(confirmationBookingId, "SERVICE_COMPLETED"),
        0
    );
    await allowNotificationWrites();
};

const rollbackFailureInvalidatesConnection = async () => {
    const customer = await createAccount();
    const service = await db.get(
        "SELECT service_id FROM services WHERE is_active = 1 ORDER BY service_id LIMIT 1"
    );
    const addressId = await createAddress(customer);
    await rejectNotificationWrites();

    const poisonedConnection = await initializedb.getRawConnection();
    const originalExec = poisonedConnection.exec.bind(poisonedConnection);
    poisonedConnection.exec = async (statement, ...parameters) => {
        if (
            typeof statement === "string" &&
            statement.trim().toUpperCase().startsWith("ROLLBACK")
        ) {
            throw new Error("Injected rollback failure");
        }
        return originalExec(statement, ...parameters);
    };

    expectStatus(
        await request("/bookings", {
            method: "POST",
            token: customer.token,
            body: {
                service_id: service.service_id,
                address_id: addressId,
                description: "Rollback failure isolation test",
                preferred_date: futureDate(1),
                preferred_time: "10:00 AM"
            }
        }),
        500
    );

    db = await initializedb();
    const replacementConnection = await initializedb.getRawConnection();
    assert.notEqual(replacementConnection, poisonedConnection);
    assert.equal(
        (await db.get(
            "SELECT COUNT(*) AS count FROM bookings WHERE user_id = ?",
            [customer.id]
        )).count,
        0
    );
    assert.equal(await notificationCount(customer.id), 0);
    await db.exec("BEGIN IMMEDIATE;");
    await db.exec("COMMIT;");
    await allowNotificationWrites();
};

const scenarios = {
    "notification-workflow": notificationWorkflow,
    "notification-rollback": notificationRollback,
    "notification-provider-rollback": providerNotificationRollback,
    "rollback-failure-invalidates-connection": rollbackFailureInvalidatesConnection
};

const closeServer = (instance) =>
    new Promise((resolve, reject) => {
        instance.close((error) => (error ? reject(error) : resolve()));
    });

const run = async () => {
    const scenarioName = process.argv[2];
    const scenario = scenarios[scenarioName];
    if (!scenario) {
        throw new Error(`Unknown notification scenario: ${scenarioName}`);
    }

    db = await initializedb();
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    await scenario();
    console.log(`Notification scenario passed: ${scenarioName}`);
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
            console.error("Unable to close notification HTTP server:", error.message);
            process.exitCode = 1;
        }

        try {
            if (db) {
                await db.close();
            }
        } catch (error) {
            console.error("Unable to close notification database:", error.message);
            process.exitCode = 1;
        }
    });
