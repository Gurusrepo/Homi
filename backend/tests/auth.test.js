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
