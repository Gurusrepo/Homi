const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assertSafeDatabasePath = require("./helpers/database-path-safety");

const backendRoot = path.resolve(__dirname, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");

const runServer = (env) =>
    new Promise((resolve) => {
        const child = spawn(process.execPath, ["server.js"], {
            cwd: backendRoot,
            env,
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
            stderr += chunk;
        });
        child.once("error", (error) => {
            resolve({ code: null, stdout, stderr: stderr + String(error) });
        });
        child.once("exit", (code) => {
            resolve({ code, stdout, stderr });
        });
    });

test("startup fails fast on invalid email configuration before listening", async () => {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "homi-lifecycle-")
    );

    try {
        const env = {
            ...process.env,
            NODE_ENV: "test",
            DATABASE_PATH: path.join(directory, "database.db"),
            HOMI_TEST_TEMP_ROOT: directory,
            OTP_SECRET: "lifecycle-otp-secret-".repeat(3),
            JWT_SECRET: "lifecycle-jwt-secret-".repeat(3),
            EMAIL_USER: "lifecycle@example.test",
            EMAIL_PASS: "lifecycle-password",
            EMAIL_OUTBOX_MAX_ATTEMPTS: "99",
            PORT: "0"
        };
        assertSafeDatabasePath(
            env.DATABASE_PATH,
            directory,
            realDatabasePath
        );

        delete env.HOMI_EMAIL_TRANSPORT;
        delete env.HOMI_EMAIL_CAPTURE_FILE;
        delete env.HOMI_SCENARIO_TEMP_ROOT;

        const result = await runServer(env);

        assert.equal(result.code, 1);
        assert.match(result.stderr, /EMAIL_OUTBOX_MAX_ATTEMPTS/);
        assert.equal(
            result.stdout.includes("Server is running"),
            false,
            "the listener must not start with invalid configuration"
        );
        assert.equal(
            fs.existsSync(env.DATABASE_PATH),
            false,
            "the database must not be opened with invalid configuration"
        );
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("server startup cannot use the test fallback with NODE_ENV=test", async () => {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "homi-rate-secret-startup-")
    );

    try {
        const env = {
            ...process.env,
            NODE_ENV: "test",
            HOMI_RATE_LIMIT_TEST_MODE: "1",
            RATE_LIMIT_SECRET: "",
            DATABASE_PATH: path.join(directory, "database.db"),
            HOMI_TEST_TEMP_ROOT: directory,
            PORT: "0"
        };
        assertSafeDatabasePath(
            env.DATABASE_PATH,
            directory,
            realDatabasePath
        );

        const result = await runServer(env);

        assert.equal(result.code, 1);
        assert.match(result.stderr, /RATE_LIMIT_SECRET/);
        assert.equal(
            result.stdout.includes("Server is running"),
            false,
            "the listener must not start with the built-in test secret"
        );
        assert.equal(
            fs.existsSync(env.DATABASE_PATH),
            false,
            "startup must reject the missing secret before opening the database"
        );
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
