const { test } = require("node:test");
const runIsolatedScenario = require("./helpers/run-isolated-scenario");

const worker = "email-change-workflow-worker.js";

test("email change updates the address and preserves existing JWTs", async () => {
    await runIsolatedScenario(
        "email-change-invalidates-old-address",
        worker
    );
});

test("a taken address is protected without leaking ownership", async () => {
    await runIsolatedScenario("taken-address-protection", worker);
});

test("authorization lock rechecks are race-free (C1-C7)", async () => {
    await runIsolatedScenario("authorization-lock-concurrency", worker);
});

test("OTP attempts, resends, expiry, concurrency and cancellation behave safely", async () => {
    await runIsolatedScenario("otp-and-limits", worker);
});

test("a password change invalidates a pending email change", async () => {
    await runIsolatedScenario("password-change-invalidates-request", worker);
});

test("a password reset invalidates a pending email change and retires its code", async () => {
    await runIsolatedScenario(
        "password-reset-invalidates-email-change",
        worker
    );
});

test("a failed password reset rolls back email-change invalidation", async () => {
    await runIsolatedScenario("password-reset-failure-rolls-back", worker);
});

test("two accounts racing for one address resolve to a single owner", async () => {
    await runIsolatedScenario("address-race", worker);
});

test("cancellation during delivery leaves the request unverifiable", async () => {
    await runIsolatedScenario("outbox-cancel-during-delivery", worker);
});

test("verification during delivery consumes the request exactly once", async () => {
    await runIsolatedScenario("outbox-verify-during-delivery", worker);
});

test("resend during delivery invalidates the in-flight code", async () => {
    await runIsolatedScenario("outbox-resend-during-delivery", worker);
});

test("resend retires a pending code that was never claimed", async () => {
    await runIsolatedScenario("outbox-pending-superseded", worker);
});

test("a queue timeout returns 503 without mutating email-change state", async () => {
    await runIsolatedScenario("queue-timeout-503", worker, {
        DB_QUEUE_TIMEOUT_MS: "100"
    });
});
