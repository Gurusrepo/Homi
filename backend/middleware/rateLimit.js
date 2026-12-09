const {
    consumeMany,
    normalizeIp
} = require("../services/rateLimitService");

const RATE_LIMITED_BODY = Object.freeze({ error: "Too many requests" });
const LIMITER_UNAVAILABLE_BODY = Object.freeze({
    error: "Unable to process, please retry"
});

const clientIp = (request) => normalizeIp(request.ip);

const sendRateLimited = (response, retryAfterSeconds) => {
    const seconds = Math.max(
        1,
        Math.ceil(Number(retryAfterSeconds) || 1)
    );

    response.set("Retry-After", String(seconds));
    return response.status(429).json(RATE_LIMITED_BODY);
};

const sendLimiterUnavailable = (response) =>
    response.status(503).json(LIMITER_UNAVAILABLE_BODY);

// Returns true when the request may proceed. When it returns false the
// response has already been sent as 429 or 503; callers must stop.
const applyRateLimit = async (response, rules) => {
    try {
        const result = await consumeMany(rules);

        if (!result.allowed) {
            sendRateLimited(response, result.retryAfterSeconds);
            return false;
        }

        return true;
    } catch (error) {
        console.error("Rate limiter failure:", error.message);
        sendLimiterUnavailable(response);
        return false;
    }
};

// Runs a limiter read/reset operation. A database failure is fail-closed:
// the response becomes 503 and the caller receives null.
const runLimiter = async (response, work) => {
    try {
        return await work();
    } catch (error) {
        console.error("Rate limiter failure:", error.message);
        sendLimiterUnavailable(response);
        return null;
    }
};

module.exports = {
    RATE_LIMITED_BODY,
    LIMITER_UNAVAILABLE_BODY,
    clientIp,
    sendRateLimited,
    sendLimiterUnavailable,
    applyRateLimit,
    runLimiter
};
