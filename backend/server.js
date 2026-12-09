require("dotenv").config();

const initializedb = require("./database/database");
const app = require("./app");
const { getEmailConfig } = require("./services/emailConfig");
const { assertCryptoReady } = require("./services/emailService");
const { startEmailOutboxDispatcher } = require("./services/emailOutbox");
const { getRateLimitConfig } = require("./services/rateLimitConfig");
const { startRateLimitCleanup } = require("./services/rateLimitService");

const PORT = Number(process.env.PORT) || 3000;

const closeServer = (server) =>
    new Promise((resolve) => {
        server.close(() => resolve());
    });

const startServer = async () => {
    try {
        // Fail fast before touching the database or the listener when the
        // email or rate-limit configuration is invalid.
        getRateLimitConfig();
        const config = getEmailConfig();
        assertCryptoReady();

        if (process.env.RATE_LIMIT_ENABLED === "false") {
            console.warn(
                "RATE_LIMIT_ENABLED=false: general persistent rate limiting " +
                "is disabled and other auth endpoints are unthrottled. " +
                "Account-scoped password-recovery budgets remain enforced."
            );
        }

        if (process.env.NODE_ENV === "production" && !process.env.TRUST_PROXY) {
            console.warn(
                "TRUST_PROXY is not set; client IP rate limits use the " +
                "direct socket address. Set TRUST_PROXY to the number of " +
                "trusted proxy hops or a trusted proxy IP/CIDR list."
            );
        }

        if (/^\d+$/.test(process.env.TRUST_PROXY || "")) {
            console.warn(
                "TRUST_PROXY hop count configured: this trusts the " +
                "X-Forwarded-For header for client IP. The application " +
                "MUST NOT be directly reachable from the internet, or " +
                "clients can spoof their IP and bypass rate limits. " +
                "Prefer explicit trusted proxy IP/CIDR configuration."
            );
        }

        await initializedb();

        const stopRateLimitCleanup = startRateLimitCleanup();
        const dispatcher = startEmailOutboxDispatcher();

        const server = app.listen(PORT, () => {
            console.log(`Server is running at http://localhost:${PORT}/`);
        });

        let shuttingDown = false;

        const shutdown = async (signal) => {
            if (shuttingDown) {
                return;
            }

            shuttingDown = true;
            console.log(`Received ${signal}, shutting down gracefully...`);

            const watchdogMs =
                config.http.shutdownTimeoutMs +
                config.outbox.shutdownTimeoutMs +
                5000;

            const watchdog = setTimeout(() => {
                console.error("Graceful shutdown timed out, forcing exit.");
                process.exit(1);
            }, watchdogMs);

            if (typeof watchdog.unref === "function") {
                watchdog.unref();
            }

            try {
                const httpTimeout = new Promise((resolve) => {
                    const timer = setTimeout(
                        resolve,
                        config.http.shutdownTimeoutMs
                    );
                    if (typeof timer.unref === "function") {
                        timer.unref();
                    }
                });

                await Promise.race([closeServer(server), httpTimeout]);
                stopRateLimitCleanup();
                await dispatcher.stop();

                const db = await initializedb();
                await db.close();

                clearTimeout(watchdog);
                process.exit(0);
            } catch (error) {
                console.error("Shutdown error:", error.stack || error);
                clearTimeout(watchdog);
                process.exit(1);
            }
        };

        process.once("SIGINT", () => shutdown("SIGINT"));
        process.once("SIGTERM", () => shutdown("SIGTERM"));
    }
    catch (err) {
        console.error("Starting server error:");
        console.error(err.stack || err);
        process.exit(1);
    }
};

startServer();
