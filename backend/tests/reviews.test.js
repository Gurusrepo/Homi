const { test } = require("node:test");
const runIsolatedScenario = require("./helpers/run-isolated-scenario");

test("review submission and customer review reads", async () => {
    await runIsolatedScenario(
        "review-submission-and-customer-read",
        "review-workflow-worker.js"
    );
});

test("review validation, ownership, and duplicate handling", async () => {
    await runIsolatedScenario(
        "review-validation-and-ownership",
        "review-workflow-worker.js"
    );
});

test("review authentication and customer isolation", async () => {
    await runIsolatedScenario(
        "review-role-isolation",
        "review-workflow-worker.js"
    );
});

test("partner review access and isolation", async () => {
    await runIsolatedScenario(
        "partner-review-access",
        "review-workflow-worker.js"
    );
});
