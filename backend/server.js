require("dotenv").config();

const initializedb = require("./database/database");
const app = require("./app");
const { getEmailConfig } = require("./services/emailConfig");
const { assertCryptoReady } = require("./services/emailService");
const { startEmailOutboxDispatcher } = require("./services/emailOutbox");

const PORT = Number(process.env.PORT) || 3000;

const closeServer = (server) =>
    new Promise((resolve) => {
        server.close(() => resolve());
    });

const startServer = async () => {
    try {
        // Fail fast before touching the database or the listener when the
        // email configuration is invalid or the outbox key is unavailable.
        const config = getEmailConfig();
        assertCryptoReady();

        await initializedb();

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
