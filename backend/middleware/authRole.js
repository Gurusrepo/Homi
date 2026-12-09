const jwt = require("jsonwebtoken");
const initializedb = require("../database/database");

/**
 * Shared database-backed authentication.
 *
 * Verifies a Bearer JWT, resolves the current account from SQLite on every
 * request, and optionally enforces a single role. Role values are kept as
 * stored in the database (for example 'PROVIDER').
 */

const UNAUTHORIZED_BODY = { error: "Unauthorized" };
const FORBIDDEN_BODY = { error: "Forbidden" };
const SERVER_ERROR_BODY = { error: "Internal server error" };

const sendUnauthorized = (response) => {
    response.set("WWW-Authenticate", 'Bearer realm="homi"');
    return response.status(401).json(UNAUTHORIZED_BODY);
};

const sendForbidden = (response) =>
    response.status(403).json(FORBIDDEN_BODY);

const createAuthenticator = ({ requiredRole = null } = {}) => {
    return async (request, response, next) => {
        const authHeader = request.headers["authorization"];

        if (typeof authHeader !== "string") {
            return sendUnauthorized(response);
        }

        const parts = authHeader.split(" ");

        // Require exactly one scheme and one token. The scheme is
        // case-insensitive; the token itself must not contain spaces.
        if (
            parts.length !== 2 ||
            !/^Bearer$/i.test(parts[0]) ||
            !parts[1]
        ) {
            return sendUnauthorized(response);
        }

        const secret = process.env.JWT_SECRET;

        if (!secret) {
            console.error("JWT_SECRET is not configured");
            return response.status(500).json(SERVER_ERROR_BODY);
        }

        let payload;

        try {
            payload = jwt.verify(parts[1], secret, {
                algorithms: ["HS256"]
            });
        } catch {
            return sendUnauthorized(response);
        }

        if (
            !payload ||
            typeof payload !== "object" ||
            !Number.isSafeInteger(payload.user_id) ||
            payload.user_id <= 0
        ) {
            return sendUnauthorized(response);
        }

        // Tokens issued before token versioning are treated as version 0.
        // They remain valid until their expiry, and are revoked as soon as
        // the account's version advances (for example after a password reset).
        const tokenVersion =
            payload.token_version === undefined ? 0 : payload.token_version;

        if (!Number.isSafeInteger(tokenVersion) || tokenVersion < 0) {
            return sendUnauthorized(response);
        }

        let user;

        try {
            const db = await initializedb();

            user = await db.get(
                `SELECT user_id, role, is_active, token_version
                 FROM users
                 WHERE user_id = ?`,
                [payload.user_id]
            );
        } catch (dbError) {
            console.error(
                "Authentication database error:",
                dbError.message
            );
            return response.status(500).json(SERVER_ERROR_BODY);
        }

        // Deleted and inactive accounts are authentication failures.
        if (!user || Number(user.is_active) !== 1) {
            return sendUnauthorized(response);
        }

        // A token whose version no longer matches the account has been
        // revoked (for example by a password reset).
        if (tokenVersion !== user.token_version) {
            return sendUnauthorized(response);
        }

        // A valid, active account with the wrong role is a forbidden request.
        if (requiredRole !== null && user.role !== requiredRole) {
            return sendForbidden(response);
        }

        request.user = {
            user_id: user.user_id,
            role: user.role
        };
        request.user_id = user.user_id;
        request.user_role = user.role;
        request.user_is_active = user.is_active;

        return next();
    };
};

const authenticate = createAuthenticator();
const authenticateWithRole = (requiredRole) =>
    createAuthenticator({ requiredRole });

module.exports = authenticateWithRole;
module.exports.authenticate = authenticate;
module.exports.authenticateWithRole = authenticateWithRole;
