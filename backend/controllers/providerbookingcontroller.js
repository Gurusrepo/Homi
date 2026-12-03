const initializedb = require("../database/database");
const createCustomerNotification = require("../services/customerNotificationService");

const invalidateAfterRollbackFailure = async (
    db,
    operation,
    rollbackError,
    originalError
) => {
    console.error(
        `${operation} rollback failed:`,
        rollbackError,
        "Original error:",
        originalError
    );
    try {
        await initializedb.invalidateConnection(db);
    } catch (invalidationError) {
        console.error(
            `${operation} database connection invalidation failed:`,
            invalidationError
        );
    }
};

/**
 * Provider booking workflow controller.
 *
 * All mutating endpoints use BEGIN IMMEDIATE transactions with ownership
 * checks (bookings.provider_id = request.user_id) and optimistic guards
 * (changes === 1) to prevent lost updates under concurrency.
 */

const confirmBooking = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const providerId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found or not assigned to this provider
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ? AND provider_id = ?`,
            [id, providerId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid
        if (booking.status !== "PROVIDER_ASSIGNED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in PROVIDER_ASSIGNED state"
            });
        }

        // Step 3: Update with optimistic guard
        const result = await db.run(
            `UPDATE bookings
             SET status = 'PROVIDER_CONFIRMED', updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'PROVIDER_ASSIGNED'`,
            [id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 4: Status history
        const statusHistory = await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'PROVIDER_ASSIGNED', 'PROVIDER_CONFIRMED', ?, 'PROVIDER', ?)`,
            [id, providerId, "Provider confirmed the booking"]
        );

        // Step 5: Assignment history
        await db.run(
            `INSERT INTO booking_assignment_history
             (booking_id, provider_id, action, performed_by, reason)
             VALUES (?, ?, 'CONFIRMED', ?, ?)`,
            [id, providerId, providerId, "Provider confirmed assignment"]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: "PARTNER_CONFIRMED",
            title: "Partner confirmed",
            message: `Your Partner confirmed booking #${id}.`,
            bookingId: id,
            sourceType: "booking_status_history",
            sourceId: statusHistory.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Booking confirmed successfully",
            booking: { booking_id: id, status: "PROVIDER_CONFIRMED" }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Confirm booking",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to confirm booking"
                });
            }
        }

        if (
            error.message &&
            (error.message.includes("SQLITE_BUSY") ||
                error.message.includes("cannot start a transaction within a transaction"))
        ) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Confirm booking error:", error.message);
        return response.status(500).json({ error: "Unable to confirm booking" });
    }
};

const rejectBooking = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const providerId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        // Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({ error: "Invalid request body" });
        }

        const { reason } = request.body;
        if (typeof reason !== "string" || !reason.trim()) {
            return response.status(400).json({
                error: "Rejection reason is required"
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found or not assigned to this provider
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ? AND provider_id = ?`,
            [id, providerId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid
        if (booking.status !== "PROVIDER_ASSIGNED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in PROVIDER_ASSIGNED state"
            });
        }

        // Step 3: Update with optimistic guard
        const result = await db.run(
            `UPDATE bookings
             SET status = 'BOOKING_REQUESTED',
                 provider_id = NULL,
                 updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'PROVIDER_ASSIGNED'`,
            [id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 4: Status history
        const statusHistory = await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'PROVIDER_ASSIGNED', 'BOOKING_REQUESTED', ?, 'PROVIDER', ?)`,
            [id, providerId, "Provider rejected assignment"]
        );

        // Step 5: Assignment history
        await db.run(
            `INSERT INTO booking_assignment_history
             (booking_id, provider_id, action, reason, performed_by)
             VALUES (?, ?, 'REJECTED', ?, ?)`,
            [id, providerId, reason.trim(), providerId]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: "PARTNER_REJECTED",
            title: "Partner declined",
            message: `The Partner declined booking #${id}.`,
            bookingId: id,
            sourceType: "booking_status_history",
            sourceId: statusHistory.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Booking assignment rejected successfully",
            booking: { booking_id: id, status: "BOOKING_REQUESTED", provider_id: null },
            rejection: { reason: reason.trim() }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Reject booking",
                    rollbackError,
                    error
                );
                return response.status(500).json({ error: "Unable to reject booking" });
            }
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Reject booking error:", error.message);
        return response.status(500).json({ error: "Unable to reject booking" });
    }
};

const submitInspection = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const providerId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        // Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({ error: "Invalid request body" });
        }

        const allowedFields = ["inspection_notes", "findings", "inspected_at"];
        const invalidFields = Object.keys(request.body).filter(
            field => !allowedFields.includes(field)
        );
        if (invalidFields.length > 0) {
            return response.status(400).json({
                error: `Unexpected fields: ${invalidFields.join(", ")}`
            });
        }

        const { inspection_notes, findings, inspected_at } = request.body;

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found or not assigned
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ? AND provider_id = ?`,
            [id, providerId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid
        if (booking.status !== "PROVIDER_CONFIRMED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in PROVIDER_CONFIRMED state"
            });
        }

        // Step 3: Check that no inspection already exists → 409 if one exists
        const existingInspection = await db.get(
            `SELECT inspection_id FROM booking_inspections WHERE booking_id = ?`,
            [id]
        );
        if (existingInspection) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Inspection already submitted for this booking"
            });
        }

        // Step 4: Insert inspection with version = 1
        const inspection = await db.run(
            `INSERT INTO booking_inspections
             (booking_id, provider_id, version, inspection_notes, findings, inspected_at, created_at, updated_at)
             VALUES (?, ?, 1, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            [id, providerId, inspection_notes, findings, inspected_at]
        );

        // Step 5: Update booking status with optimistic guard
        const result = await db.run(
            `UPDATE bookings
             SET status = 'INSPECTION', updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'PROVIDER_CONFIRMED'`,
            [id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 6: Status history
        await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'PROVIDER_CONFIRMED', 'INSPECTION', ?, 'PROVIDER', ?)`,
            [id, providerId, "Provider submitted inspection"]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: "INSPECTION_COMPLETED",
            title: "Inspection completed",
            message: `The inspection for booking #${id} is complete.`,
            bookingId: id,
            sourceType: "booking_inspections",
            sourceId: inspection.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Inspection submitted successfully",
            booking: { booking_id: id, status: "INSPECTION" }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Submit inspection",
                    rollbackError,
                    error
                );
                return response.status(500).json({ error: "Unable to submit inspection" });
            }
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Submit inspection error:", error.message);
        return response.status(500).json({ error: "Unable to submit inspection" });
    }
};

const submitEstimate = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const providerId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        // Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({ error: "Invalid request body" });
        }

        const allowedFields = ["estimated_price", "final_price_proposed", "estimate_details"];
        const invalidFields = Object.keys(request.body).filter(
            field => !allowedFields.includes(field)
        );
        if (invalidFields.length > 0) {
            return response.status(400).json({
                error: `Unexpected fields: ${invalidFields.join(", ")}`
            });
        }

        const { estimated_price, final_price_proposed, estimate_details } = request.body;

        if (typeof estimated_price !== "number" || estimated_price < 0) {
            return response.status(400).json({
                error: "Estimated price must be a non-negative number"
            });
        }

        if (final_price_proposed !== undefined &&
            (typeof final_price_proposed !== "number" || final_price_proposed < 0)) {
            return response.status(400).json({
                error: "Final price proposed must be a non-negative number"
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found or not assigned
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ? AND provider_id = ?`,
            [id, providerId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        const currentStatus = booking.status;

        // Step 2: Get current estimate (if any) for revision validation
        const currentEstimate = await db.get(
            `SELECT * FROM booking_estimates
             WHERE booking_id = ?
             ORDER BY version DESC
             LIMIT 1`,
            [id]
        );

        let isRevision = false;
        let nextVersion = 1;

        if (currentStatus === "INSPECTION") {
            // First submission
            const pendingCount = await db.get(
                `SELECT COUNT(*) AS count FROM booking_estimates WHERE booking_id = ? AND status = 'PENDING'`,
                [id]
            );
            if (pendingCount.count > 0) {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
                return response.status(409).json({
                    error: "A PENDING estimate already exists for this booking"
                });
            }
            nextVersion = 1;
        } else if (currentStatus === "ESTIMATE_SUBMITTED") {
            // Revision submission - only allowed if current estimate is REJECTED
            if (!currentEstimate || currentEstimate.status !== "REJECTED") {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
                return response.status(409).json({
                    error: "Cannot submit revision; existing estimate is not rejected"
                });
            }
            const pendingCount = await db.get(
                `SELECT COUNT(*) AS count FROM booking_estimates WHERE booking_id = ? AND status = 'PENDING'`,
                [id]
            );
            if (pendingCount.count > 0) {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
                return response.status(409).json({
                    error: "A PENDING estimate already exists for this booking"
                });
            }
            nextVersion = currentEstimate.version + 1;
            isRevision = true;
        } else {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in a state that accepts estimates"
            });
        }

        // Step 3: Insert estimate
        const estimate = await db.run(
            `INSERT INTO booking_estimates
             (booking_id, provider_id, version, estimated_price, final_price_proposed, estimate_details, status, submitted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'PENDING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            [id, providerId, nextVersion, estimated_price, final_price_proposed, estimate_details]
        );

        // Step 4: Update booking status (only for first submission, not revision)
        if (!isRevision) {
            const result = await db.run(
                `UPDATE bookings
                 SET status = 'ESTIMATE_SUBMITTED', updated_at = CURRENT_TIMESTAMP
                 WHERE booking_id = ? AND status = 'INSPECTION'`,
                [id]
            );
            if (result.changes !== 1) {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
                return response.status(409).json({
                    error: "Booking was modified by another request"
                });
            }
        }

        // Step 5: Status history
        await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, ?, ?, ?, 'PROVIDER', ?)`,
            [
                id,
                currentStatus,
                isRevision ? "ESTIMATE_SUBMITTED" : "ESTIMATE_SUBMITTED",
                providerId,
                isRevision
                    ? `Estimate version ${nextVersion} resubmitted`
                    : `Estimate version ${nextVersion} submitted`
            ]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: isRevision ? "ESTIMATE_REVISED" : "ESTIMATE_SUBMITTED",
            title: isRevision ? "Estimate revised" : "Estimate submitted",
            message: isRevision
                ? `A revised estimate for booking #${id} is ready for review.`
                : `An estimate for booking #${id} is ready for review.`,
            bookingId: id,
            sourceType: "booking_estimates",
            sourceId: estimate.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Estimate submitted successfully",
            booking: { booking_id: id, status: "ESTIMATE_SUBMITTED" },
            estimate: {
                version: nextVersion,
                estimated_price,
                final_price_proposed,
                status: "PENDING"
            }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Submit estimate",
                    rollbackError,
                    error
                );
                return response.status(500).json({ error: "Unable to submit estimate" });
            }
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Submit estimate error:", error.message);
        return response.status(500).json({ error: "Unable to submit estimate" });
    }
};

const startService = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const providerId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found or not assigned
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ? AND provider_id = ?`,
            [id, providerId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid
        if (booking.status !== "CUSTOMER_APPROVED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in CUSTOMER_APPROVED state"
            });
        }

        // Step 3: Update with optimistic guard
        const result = await db.run(
            `UPDATE bookings
             SET status = 'SERVICE_IN_PROGRESS', updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'CUSTOMER_APPROVED'`,
            [id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 4: Status history
        const statusHistory = await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'CUSTOMER_APPROVED', 'SERVICE_IN_PROGRESS', ?, 'PROVIDER', ?)`,
            [id, providerId, "Provider started service"]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: "SERVICE_STARTED",
            title: "Service started",
            message: `Service for booking #${id} has started.`,
            bookingId: id,
            sourceType: "booking_status_history",
            sourceId: statusHistory.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Service started successfully",
            booking: { booking_id: id, status: "SERVICE_IN_PROGRESS" }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Start service",
                    rollbackError,
                    error
                );
                return response.status(500).json({ error: "Unable to start service" });
            }
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Start service error:", error.message);
        return response.status(500).json({ error: "Unable to start service" });
    }
};

const completeService = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const providerId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found or not assigned
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ? AND provider_id = ?`,
            [id, providerId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid
        if (booking.status !== "SERVICE_IN_PROGRESS") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in SERVICE_IN_PROGRESS state"
            });
        }

        // Step 3: Update with optimistic guard
        const result = await db.run(
            `UPDATE bookings
             SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'SERVICE_IN_PROGRESS'`,
            [id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 4: Status history
        const statusHistory = await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'SERVICE_IN_PROGRESS', 'COMPLETED', ?, 'PROVIDER', ?)`,
            [id, providerId, "Provider completed service"]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: "SERVICE_COMPLETED",
            title: "Service completed",
            message: `Service for booking #${id} has been completed.`,
            bookingId: id,
            sourceType: "booking_status_history",
            sourceId: statusHistory.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Service completed successfully",
            booking: { booking_id: id, status: "COMPLETED" }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Complete service",
                    rollbackError,
                    error
                );
                return response.status(500).json({ error: "Unable to complete service" });
            }
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Complete service error:", error.message);
        return response.status(500).json({ error: "Unable to complete service" });
    }
};

const getProviderBookings = async (request, response) => {
    try {
        const providerId = request.user_id;

        if (!Number.isInteger(providerId) || providerId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        const { page = "1", limit = "10", status } = request.query;

        if (!/^[1-9]\d*$/.test(page) || !/^[1-9]\d*$/.test(limit)) {
            return response.status(400).json({
                error: "Page and limit must be positive integers"
            });
        }

        const currentPage = Number(page);
        const pageLimit = Number(limit);

        if (!Number.isSafeInteger(currentPage) || !Number.isSafeInteger(pageLimit) || pageLimit > 50) {
            return response.status(400).json({
                error: "Invalid pagination values. Maximum limit is 50"
            });
        }

        const db = await initializedb();

        const offset = (currentPage - 1) * pageLimit;
        if (!Number.isSafeInteger(offset)) {
            return response.status(400).json({ error: "Page number is too large" });
        }

        let conditions = "WHERE b.provider_id = ?";
        let params = [providerId];

        if (status !== undefined) {
            if (typeof status !== "string") {
                return response.status(400).json({ error: "Invalid booking status" });
            }
            conditions += " AND b.status = ?";
            params.push(status);
        }

        const countQuery = `
            SELECT COUNT(*) AS totalBookings
            FROM bookings b
            ${conditions}
        `;
        const countResult = await db.get(countQuery, params);
        const totalBookings = countResult.totalBookings;
        const totalPages = Math.ceil(totalBookings / pageLimit);

        const bookingsQuery = `
            SELECT
                b.booking_id, b.user_id, b.service_id, b.address_id,
                b.address_label, b.street, b.city, b.state, b.pincode, b.landmark,
                b.description, b.booking_base_price, b.estimated_price, b.final_price,
                b.preferred_date, b.preferred_time, b.status,
                b.created_at, b.updated_at
            FROM bookings b
            ${conditions}
            ORDER BY b.created_at DESC, b.booking_id DESC
            LIMIT ? OFFSET ?
        `;
        const bookings = await db.all(bookingsQuery, [...params, pageLimit, offset]);

        return response.status(200).json({
            message: "Provider bookings fetched successfully",
            pagination: { currentPage, limit: pageLimit, totalBookings, totalPages },
            bookings
        });

    } catch (err) {
        console.error("Get provider bookings error:", err.message);
        return response.status(500).json({ error: "Unable to fetch bookings" });
    }
};

module.exports = {
    confirmBooking,
    rejectBooking,
    submitInspection,
    submitEstimate,
    startService,
    completeService,
    getProviderBookings
};
