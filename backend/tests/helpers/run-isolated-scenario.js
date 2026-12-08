const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const assertSafeDatabasePath = require("./database-path-safety");

const backendRoot = path.resolve(__dirname, "..", "..");
const workerPaths = {
    "booking-workflow-worker.js": path.join(
        __dirname,
        "booking-workflow-worker.js"
    ),
    "notification-workflow-worker.js": path.join(
        __dirname,
        "notification-workflow-worker.js"
    ),
    "review-workflow-worker.js": path.join(
        __dirname,
        "review-workflow-worker.js"
    ),
    "auth-workflow-worker.js": path.join(
        __dirname,
        "auth-workflow-worker.js"
    ),
    "email-change-workflow-worker.js": path.join(
        __dirname,
        "email-change-workflow-worker.js"
    )
};
const realDatabasePath = path.join(backendRoot, "database", "database.db");

const runIsolatedScenario = async (
    scenario,
    workerName = "booking-workflow-worker.js",
    envOverrides = {}
) => {
    const configuredRoot = process.env.HOMI_TEST_TEMP_ROOT;
    if (!configuredRoot) {
        throw new Error("Run booking integration tests through npm test");
    }

    const workerPath = workerPaths[workerName];
    if (!workerPath) {
        throw new Error(`Unknown isolated scenario worker: ${workerName}`);
    }

    const tempRoot = fs.realpathSync(configuredRoot);
    const scenarioDirectory = await fs.promises.mkdtemp(
        path.join(tempRoot, "booking-scenario-")
    );
    const databasePath = path.join(scenarioDirectory, "database.db");
    let stdout = "";
    let stderr = "";

    try {
        assertSafeDatabasePath(
            databasePath,
            scenarioDirectory,
            realDatabasePath
        );

        const childEnv = {
            ...process.env,
            ...envOverrides,
            NODE_ENV: "test",
            DATABASE_PATH: databasePath,
            JWT_SECRET: crypto.randomBytes(32).toString("hex"),
            OTP_SECRET: crypto.randomBytes(32).toString("hex"),
            EMAIL_USER: "homi-tests@example.test",
            EMAIL_PASS: "homi-test-email-password",
            EMAIL_CHANGE_COOLDOWN_SECONDS: "0",
            EMAIL_CHANGE_MAX_PER_HOUR: "100",
            HOMI_EMAIL_TRANSPORT: "capture",
            HOMI_EMAIL_CAPTURE_FILE: path.join(
                scenarioDirectory,
                "captured-emails.ndjson"
            ),
            HOMI_SCENARIO_TEMP_ROOT: scenarioDirectory
        };

        const result = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [workerPath, scenario], {
                cwd: backendRoot,
                env: childEnv,
                stdio: ["ignore", "pipe", "pipe"]
            });

            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk) => { stdout += chunk; });
            child.stderr.on("data", (chunk) => { stderr += chunk; });
            child.once("error", reject);
            child.once("exit", (code, signal) => resolve({ code, signal }));
        });

        if (result.code !== 0) {
            throw new Error(
                [
                    `Scenario "${scenario}" failed (exit ${result.code}, signal ${result.signal || "none"}).`,
                    stdout.trim(),
                    stderr.trim()
                ].filter(Boolean).join("\n")
            );
        }
    } finally {
        await fs.promises.rm(scenarioDirectory, {
            recursive: true,
            force: true
        });
    }
};

module.exports = runIsolatedScenario;
