const { test } = require("node:test");
const runIsolatedScenario = require("./helpers/run-isolated-scenario");

test("customer login, ownership, and booking API compatibility", async () => {
    await runIsolatedScenario("customer-api-and-ownership");
});

test("admin authorization and provider assignment", async () => {
    await runIsolatedScenario("admin-assignment");
});

test("provider confirmation and assignment rejection", async () => {
    await runIsolatedScenario("provider-confirmation-and-rejection");
});

test("inspection, estimate revision, approval, and service lifecycle", async () => {
    await runIsolatedScenario("estimate-and-service-lifecycle");
});

test("customer cancellation and admin cancellation review", async () => {
    await runIsolatedScenario("customer-cancellation-and-admin-review");
});

test("concurrent confirmation by the assigned provider is applied once", async () => {
    await runIsolatedScenario("concurrent-confirmation");
});
