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
 * Admin booking workflow controller.
 *
 * Admin endpoints operate on any booking (no ownership restriction) but
 * validate provider role/is_active for assignment. All mutations use
 * BEGIN IMMEDIATE transactions with optimistic guards.
 */

const assignProvider = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const adminId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(adminId) || adminId <= 0) {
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

        const { provider_id } = request.body;

        if (!Number.isInteger(provider_id) || provider_id <= 0) {
            return response.status(400).json({
                error: "Valid provider ID is required"
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup booking → 404 if not found (admin sees all)
        const booking = await db.get(
            `SELECT booking_id, status, provider_id, user_id
             FROM bookings
             WHERE booking_id = ?`,
            [id]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Validate provider role and is_active → 403 if invalid
        const provider = await db.get(
            `SELECT user_id, role, is_active
             FROM users
             WHERE user_id = ?`,
            [provider_id]
        );

        if (!provider) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(403).json({
                error: "Provider not found"
            });
        }

        if (provider.role !== "PROVIDER") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(403).json({
                error: "User is not a provider"
            });
        }

        if (provider.is_active !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(403).json({
                error: "Provider account is not active"
            });
        }

        // Step 3: Status check → 409 if invalid
        if (booking.status !== "BOOKING_REQUESTED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in BOOKING_REQUESTED state"
            });
        }

        // Step 4: Update with optimistic guard
        const result = await db.run(
            `UPDATE bookings
             SET status = 'PROVIDER_ASSIGNED', provider_id = ?, updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'BOOKING_REQUESTED'`,
            [provider_id, id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 5: Status history
        await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'BOOKING_REQUESTED', 'PROVIDER_ASSIGNED', ?, 'ADMIN', ?)`,
            [id, adminId, "Admin assigned provider to booking"]
        );

        // Step 6: Assignment history
        const assignment = await db.run(
            `INSERT INTO booking_assignment_history
             (booking_id, provider_id, action, performed_by, reason)
             VALUES (?, ?, 'ASSIGNED', ?, ?)`,
            [id, provider_id, adminId, "Admin assigned provider"]
        );

        await createCustomerNotification(db, {
            customerId: booking.user_id,
            type: "PARTNER_ASSIGNED",
            title: "Partner assigned",
            message: `A Partner has been assigned to booking #${id}.`,
            bookingId: id,
            sourceType: "booking_assignment_history",
            sourceId: assignment.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Provider assigned successfully",
            booking: {
                booking_id: id,
                status: "PROVIDER_ASSIGNED",
                provider_id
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
                    "Assign provider",
                    rollbackError,
                    error
                );
                return response.status(500).json({ error: "Unable to assign provider" });
            }
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Assign provider error:", error.message);
        return response.status(500).json({ error: "Unable to assign provider" });
    }
};

const reviewCancellation = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const adminId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(adminId) || adminId <= 0) {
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

        const allowedFields = ["review_status", "review_notes"];
        const invalidFields = Object.keys(request.body).filter(
            field => !allowedFields.includes(field)
        );
        if (invalidFields.length > 0) {
            return response.status(400).json({
                error: `Unexpected fields: ${invalidFields.join(", ")}`
            });
        }

        const { review_status, review_notes } = request.body;

        const allowedReviewStatuses = ["JUSTIFIED", "UNJUSTIFIED"];
        if (typeof review_status !== "string" || !allowedReviewStatuses.includes(review_status)) {
            return response.status(400).json({
                error: "review_status must be 'JUSTIFIED' or 'UNJUSTIFIED'"
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup cancellation → 404 if not found
        const cancellation = await db.get(
            `SELECT cancellation_id, booking_id, review_status
             FROM customer_booking_cancellations
             WHERE booking_id = ?`,
            [id]
        );

        if (!cancellation) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Cancellation not found" });
        }

        // Step 2: Check if already reviewed → 409
        if (cancellation.review_status !== "PENDING") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Cancellation already reviewed"
            });
        }

        // Step 3: Update cancellation
        const result = await db.run(
            `UPDATE customer_booking_cancellations
             SET review_status = ?, review_notes = ?, reviewed_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND review_status = 'PENDING'`,
            [review_status, review_notes ? review_notes.trim() : null, id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Cancellation was modified by another request"
            });
        }

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Cancellation review recorded successfully",
            cancellation: {
                booking_id: id,
                review_status,
                review_notes: review_notes ? review_notes.trim() : null,
                reviewed_at: new Date().toISOString()
            }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Review cancellation",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to review cancellation"
                });
            }
            transactionStarted = false;
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Review cancellation error:", error.message);
        return response.status(500).json({ error: "Unable to review cancellation" });
    }
};

const getAllBookings = async (request, response) => {
    try {
        const adminId = request.user_id;

        if (!Number.isInteger(adminId) || adminId <= 0) {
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

        let conditions = "";
        let params = [];

        if (status !== undefined) {
            if (typeof status !== "string") {
                return response.status(400).json({ error: "Invalid booking status" });
            }
            conditions = "WHERE b.status = ?";
            params = [status];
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
                b.booking_id, b.user_id, b.provider_id, b.service_id, b.address_id,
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
            message: "All bookings fetched successfully",
            pagination: { currentPage, limit: pageLimit, totalBookings, totalPages },
            bookings
        });

    } catch (err) {
        console.error("Get all bookings error:", err.message);
        return response.status(500).json({ error: "Unable to fetch bookings" });
    }
};

module.exports = {
    assignProvider,
    reviewCancellation,
    getAllBookings
};
