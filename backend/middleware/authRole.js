const jwt = require("jsonwebtoken");

/**
 * Shared role-based authentication factory.
 *
 * Resolves role and is_active from the current SQLite users record on every
 * request. Does not add role claims to JWTs; existing customer sessions remain
 * valid. Role values are kept as stored in the database (e.g. 'PROVIDER').
 *
 * @param {string} requiredRole - 'PROVIDER' or 'ADMIN'
 * @returns {Function} Express middleware
 */
const authenticateWithRole = (requiredRole) => {
    return async (request, response, next) => {
        const authHeader = request.headers["authorization"];

        if (!authHeader) {
            return response.status(401).send("Unauthorized");
        }

        const parts = authHeader.split(" ");

        // Strictly require the Bearer scheme and exactly one token.
        if (parts.length !== 2 || parts[0] !== "Bearer") {
            return response.status(401).send("Unauthorized");
        }

        const token = parts[1];

        const secret = process.env.JWT_SECRET;

        if (!secret) {
            return response.status(500).send("Server configuration error");
        }

        jwt.verify(token, secret, async (error, payload) => {
            if (error) {
                return response.status(401).send("Unauthorized");
            }

            const userId = payload && payload.user_id;

            if (!Number.isInteger(userId) || userId <= 0) {
                return response.status(401).send("Unauthorized");
            }

            let db;
            try {
                db = await require("../database/database")();

                const row = await db.get(
                    "SELECT role, is_active FROM users WHERE user_id = ?",
                    [userId]
                );

                if (!row) {
                    return response.status(401).send("Unauthorized");
                }

                request.user_id = userId;
                request.user_role = row.role;
                request.user_is_active = row.is_active;

                if (row.role !== requiredRole) {
                    return response.status(403).send("Forbidden");
                }

                if (row.is_active !== 1) {
                    return response.status(403).send("Forbidden");
                }

                next();
            } catch (dbError) {
                console.error(
                    "Role authentication database error:",
                    dbError.message
                );
                return response.status(500).send("Internal server error");
            }
        });
    };
};

module.exports = authenticateWithRole;
