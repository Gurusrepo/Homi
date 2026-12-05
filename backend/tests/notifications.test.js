const { test } = require("node:test");
const runIsolatedScenario = require("./helpers/run-isolated-scenario");

test("notification events, ownership, pagination, and read state", async () => {
    await runIsolatedScenario(
        "notification-workflow",
        "notification-workflow-worker.js"
    );
});

test("notification failures roll back booking mutations", async () => {
    await runIsolatedScenario(
        "notification-rollback",
        "notification-workflow-worker.js"
    );
});

test("provider notification failures roll back workflow mutations", async () => {
    await runIsolatedScenario(
        "notification-provider-rollback",
        "notification-workflow-worker.js"
    );
});

test("rollback failure invalidates the shared database connection", async () => {
    await runIsolatedScenario(
        "rollback-failure-invalidates-connection",
        "notification-workflow-worker.js"
    );
});
