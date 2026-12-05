const initializedb = require("../database/database");

const getProviderReviews = async (request, response) => {
    try {
        const providerId = request.user_id;

        if (!Number.isInteger(providerId) || providerId <= 0) {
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
             FROM booking_reviews r
             INNER JOIN bookings b
                 ON r.booking_id = b.booking_id
             WHERE b.provider_id = ? AND b.status = 'COMPLETED'`,
            [providerId]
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
             WHERE b.provider_id = ? AND b.status = 'COMPLETED'
             ORDER BY r.created_at DESC, r.review_id DESC
             LIMIT ? OFFSET ?`,
            [providerId, pageLimit, offset]
        );

        return response.status(200).json({
            message: "Partner reviews fetched successfully",
            pagination: {
                currentPage,
                limit: pageLimit,
                totalReviews,
                totalPages
            },
            reviews
        });
    } catch (error) {
        console.error("Get partner reviews error:", error.message);
        return response.status(500).json({
            error: "Unable to fetch reviews"
        });
    }
};

const getProviderReview = async (request, response) => {
    try {
        const providerId = request.user_id;
        const reviewId = request.params.reviewId;

        if (!Number.isInteger(providerId) || providerId <= 0) {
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
             WHERE r.review_id = ?
               AND b.provider_id = ?
               AND b.status = 'COMPLETED'`,
            [id, providerId]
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
        console.error("Get partner review error:", error.message);
        return response.status(500).json({
            error: "Unable to fetch review"
        });
    }
};

module.exports = {
    getProviderReviews,
    getProviderReview
};
