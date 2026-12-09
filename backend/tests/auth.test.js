const { test } = require("node:test");
const runIsolatedScenario = require("./helpers/run-isolated-scenario");

const authWorker = "auth-workflow-worker.js";

test("active login succeeds and inactive or deleted accounts are rejected", async () => {
    await runIsolatedScenario("login-and-account-state", authWorker);
});

test("missing, malformed, and invalid tokens are rejected uniformly", async () => {
    await runIsolatedScenario("header-and-token-validation", authWorker);
});

test("customer, Partner, and Admin role boundaries are enforced", async () => {
    await runIsolatedScenario("role-matrix", authWorker);
});

test("ownership checks and FIFO queued authentication remain intact", async () => {
    await runIsolatedScenario("ownership-and-concurrency", authWorker);
});

test("a password reset revokes Customer, Partner, and Admin tokens", async () => {
    await runIsolatedScenario(
        "password-reset-revokes-tokens",
        authWorker
    );
});

test("token version claims are validated and legacy tokens are version 0", async () => {
    await runIsolatedScenario("token-version-claims", authWorker);
});

test("a failed password reset rolls back token version revocation", async () => {
    await runIsolatedScenario(
        "reset-rollback-preserves-tokens",
        authWorker
    );
});

test("registration verification delivers OTP and issues the authenticated session", { timeout: 120000 }, async () => {
    await runIsolatedScenario(
        "registration-email-verification",
        authWorker,
        {
            RATE_LIMIT_REGISTER_EMAIL_MAX: "1000",
            RATE_LIMIT_REGISTER_IP_MAX: "100",
            RATE_LIMIT_REGISTER_IP_DAILY_MAX: "1000"
        }
    );
});

test("registration resends use the registration rate limits", { timeout: 120000 }, async () => {
    await runIsolatedScenario(
        "registration-resend-rate-limit",
        authWorker,
        {
            RATE_LIMIT_REGISTER_EMAIL_MAX: "2",
            RATE_LIMIT_REGISTER_IP_MAX: "100",
            RATE_LIMIT_REGISTER_IP_DAILY_MAX: "1000"
        }
    );
});

test("concurrent logins and a password reset serialize safely", async () => {
    await runIsolatedScenario("concurrent-login-and-reset", authWorker);
});
