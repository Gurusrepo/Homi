const initializedb = require("../database/database");

const COMMENT_MAX_LENGTH = 600;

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

const submitReview = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const userId = request.user_id;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({
                error: "Invalid authentication"
            });
        }

        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({
                error: "Invalid request body"
            });
        }

        const allowedFields = ["booking_id", "rating", "comment"];
        const invalidFields = Object.keys(request.body).filter(
            (field) => !allowedFields.includes(field)
        );

        if (invalidFields.length > 0) {
            return response.status(400).json({
                error: `Unexpected fields: ${invalidFields.join(", ")}`
            });
        }

        const { booking_id, rating, comment } = request.body;

        if (!Number.isInteger(booking_id) || booking_id <= 0) {
            return response.status(400).json({
                error: "Invalid booking ID"
            });
        }

        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return response.status(400).json({
                error: "Rating must be an integer between 1 and 5"
            });
        }

        if (typeof comment !== "string") {
            return response.status(400).json({
                error: "Comment must be a non-empty string"
            });
        }

        const normalizedComment = comment.trim();

        if (!normalizedComment) {
            return response.status(400).json({
                error: "Comment must be a non-empty string"
            });
        }

        if (normalizedComment.length > COMMENT_MAX_LENGTH) {
            return response.status(400).json({
                error: `Comment cannot exceed ${COMMENT_MAX_LENGTH} characters`
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        const booking = await db.get(
            `SELECT booking_id, status
             FROM bookings
             WHERE booking_id = ? AND user_id = ?`,
            [booking_id, userId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({
                error: "Booking not found"
            });
        }

        if (booking.status !== "COMPLETED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Only completed bookings can be reviewed"
            });
        }

        const existingReview = await db.get(
            `SELECT review_id
             FROM booking_reviews
             WHERE booking_id = ?`,
            [booking_id]
        );

        if (existingReview) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Review already submitted for this booking"
            });
        }

        const insertResult = await db.run(
            `INSERT INTO booking_reviews
             (booking_id, customer_id, rating, comment)
             VALUES (?, ?, ?, ?)`,
            [booking_id, userId, rating, normalizedComment]
        );

        const review = await db.get(
            `SELECT r.review_id, r.booking_id, s.service_name,
                    r.rating, r.comment, r.created_at
             FROM booking_reviews r
             INNER JOIN bookings b
                 ON r.booking_id = b.booking_id
             INNER JOIN services s
                 ON b.service_id = s.service_id
             WHERE r.review_id = ?`,
            [insertResult.lastID]
        );

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(201).json({
            message: "Review submitted successfully",
            review
        });
    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Review submission",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to submit review"
                });
            }
        }

        if (
            error.message &&
            error.message.includes(
                "UNIQUE constraint failed: booking_reviews.booking_id"
            )
        ) {
            return response.status(409).json({
                error: "Review already submitted for this booking"
            });
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Submit review error:", error.message);
        return response.status(500).json({
            error: "Unable to submit review"
        });
    }
};

const getCustomerReviews = async (request, response) => {
    try {
        const userId = request.user_id;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({
                error: "Invalid authentication"
            });
        }

        const { page = "1", limit = "10" } = request.query;

        if (!/^[1-9]\d*$/.test(page) || !/^[1-9]\d*$/.test(limit)) {
            return response.status(400).json({
                error: "Page and limit must be positive integers"
            });
        }

        const currentPage = Number(page);
        const pageLimit = Number(limit);

        if (
            !Number.isSafeInteger(currentPage) ||
            !Number.isSafeInteger(pageLimit) ||
            pageLimit > 50
        ) {
            return response.status(400).json({
                error: "Invalid pagination values. Maximum limit is 50"
            });
        }

        const offset = (currentPage - 1) * pageLimit;

        if (!Number.isSafeInteger(offset)) {
            return response.status(400).json({
                error: "Page number is too large"
            });
        }

        const db = await initializedb();
        const countResult = await db.get(
            `SELECT COUNT(*) AS totalReviews
             FROM booking_reviews
             WHERE customer_id = ?`,
            [userId]
        );
        const totalReviews = countResult.totalReviews;
        const totalPages = Math.ceil(totalReviews / pageLimit);

        const reviews = await db.all(
            `SELECT r.review_id, r.booking_id, s.service_name,
                    r.rating, r.comment, r.created_at
             FROM booking_reviews r
             INNER JOIN bookings b
                 ON r.booking_id = b.booking_id
             INNER JOIN services s
                 ON b.service_id = s.service_id
             WHERE r.customer_id = ?
             ORDER BY r.created_at DESC, r.review_id DESC
             LIMIT ? OFFSET ?`,
            [userId, pageLimit, offset]
        );

        return response.status(200).json({
            message: "Reviews fetched successfully",
            pagination: {
                currentPage,
                limit: pageLimit,
                totalReviews,
                totalPages
            },
            reviews
        });
    } catch (error) {
        console.error("Get customer reviews error:", error.message);
        return response.status(500).json({
            error: "Unable to fetch reviews"
        });
    }
};

const getCustomerReview = async (request, response) => {
    try {
        const userId = request.user_id;
        const reviewId = request.params.reviewId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({
                error: "Invalid authentication"
            });
        }

        if (!/^[1-9]\d*$/.test(reviewId)) {
            return response.status(400).json({
                error: "Invalid review ID"
            });
        }

        const id = Number(reviewId);

        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({
                error: "Invalid review ID"
            });
        }

        const db = await initializedb();
        const review = await db.get(
            `SELECT r.review_id, r.booking_id, s.service_name,
                    r.rating, r.comment, r.created_at
             FROM booking_reviews r
             INNER JOIN bookings b
                 ON r.booking_id = b.booking_id
             INNER JOIN services s
                 ON b.service_id = s.service_id
             WHERE r.review_id = ? AND r.customer_id = ?`,
            [id, userId]
        );

        if (!review) {
            return response.status(404).json({
                error: "Review not found"
            });
        }

        return response.status(200).json({
            message: "Review fetched successfully",
            review
        });
    } catch (error) {
        console.error("Get customer review error:", error.message);
        return response.status(500).json({
            error: "Unable to fetch review"
        });
    }
};

module.exports = {
    submitReview,
    getCustomerReviews,
    getCustomerReview
};
