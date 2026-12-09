const { test } = require("node:test");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const assertSafeDatabasePath = require("./helpers/database-path-safety");

const backendRoot = path.resolve(__dirname, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");
const workerPath = path.join(
    __dirname,
    "helpers",
    "rate-limit-workflow-worker.js"
);

const HIGH_LIMITS = {
    RATE_LIMIT_LOGIN_PAIR_MAX: "1000",
    RATE_LIMIT_LOGIN_ACCOUNT_MAX: "10000",
    RATE_LIMIT_LOGIN_IP_MAX: "10000",
    RATE_LIMIT_LOGIN_IP_DAILY_MAX: "100000",
    RATE_LIMIT_REGISTER_IP_MAX: "1000",
    RATE_LIMIT_REGISTER_IP_DAILY_MAX: "10000",
    RATE_LIMIT_REGISTER_EMAIL_MAX: "1000",
    RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "100",
    RATE_LIMIT_FORGOT_EMAIL_MAX: "1000",
    RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "10000",
    RATE_LIMIT_FORGOT_ACCOUNT_ISSUANCE_DAILY_MAX: "1000",
    RATE_LIMIT_FORGOT_IP_MAX: "10000",
    RATE_LIMIT_FORGOT_IP_DAILY_MAX: "100000",
    RATE_LIMIT_RESET_EMAIL_MAX: "1000",
    RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "10000",
    RATE_LIMIT_RESET_ACCOUNT_FAILURE_DAILY_MAX: "1000",
    RATE_LIMIT_RESET_IP_MAX: "10000",
    RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "10000",
    RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "10000",
    RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "10000",
    RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "10000",
    RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "10000"
};

const baseEnvironment = (scenarioDirectory) => ({
    ...process.env,
    ...HIGH_LIMITS,
    NODE_ENV: "test",
    TRUST_PROXY: "",
    DATABASE_PATH: path.join(scenarioDirectory, "database.db"),
    HOMI_SCENARIO_TEMP_ROOT: scenarioDirectory,
    JWT_SECRET: crypto.randomBytes(32).toString("base64"),
    OTP_SECRET: crypto.randomBytes(32).toString("base64"),
    RATE_LIMIT_SECRET: crypto.randomBytes(32).toString("base64url"),
    EMAIL_USER: "homi-rate-limit-tests@example.test",
    EMAIL_PASS: "homi-rate-limit-test-password",
    HOMI_EMAIL_TRANSPORT: "capture",
    HOMI_EMAIL_CAPTURE_FILE: path.join(
        scenarioDirectory,
        "captured-emails.ndjson"
    ),
    EMAIL_CHANGE_COOLDOWN_SECONDS: "0",
    EMAIL_CHANGE_MAX_PER_HOUR: "100"
});

const createScenarioDirectory = async () => {
    const configuredRoot = process.env.HOMI_TEST_TEMP_ROOT;

    if (!configuredRoot) {
        throw new Error("Run rate-limit integration tests through npm test");
    }

    const tempRoot = fs.realpathSync(configuredRoot);

    return fs.promises.mkdtemp(
        path.join(tempRoot, "rate-limit-scenario-")
    );
};

const spawnWorker = (scenarioDirectory, scenario, env) => {
    const databasePath = path.join(scenarioDirectory, "database.db");

    assertSafeDatabasePath(
        databasePath,
        scenarioDirectory,
        realDatabasePath
    );

    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerPath, scenario], {
            cwd: backendRoot,
            env: {
                ...env,
                DATABASE_PATH: databasePath,
                HOMI_SCENARIO_TEMP_ROOT: scenarioDirectory
            },
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            child.kill();
            reject(
                new Error(
                    `Scenario "${scenario}" timed out.\n${stdout}\n${stderr}`
                )
            );
        }, 120000);

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once("exit", (code, signal) => {
            clearTimeout(timer);

            if (code === 0) {
                resolve();
                return;
            }

            reject(
                new Error(
                    [
                        `Scenario "${scenario}" failed (exit ${code}, signal ${signal || "none"}).`,
                        stdout.trim(),
                        stderr.trim()
                    ].filter(Boolean).join("\n")
                )
            );
        });
    });
};

const runScenario = async (scenario, overrides = {}) => {
    const scenarioDirectory = await createScenarioDirectory();

    try {
        await spawnWorker(
            scenarioDirectory,
            scenario,
            {
                ...baseEnvironment(scenarioDirectory),
                ...overrides
            }
        );
    } finally {
        await fs.promises.rm(scenarioDirectory, {
            recursive: true,
            force: true
        });
    }
};

test("login pair and account buckets throttle failures without leaking identifiers", { timeout: 120000 }, async () => {
    await runScenario("login-pair-and-account", {
        RATE_LIMIT_LOGIN_PAIR_MAX: "5",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "100",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    });
});

test("a locked account does not lock a different account", { timeout: 120000 }, async () => {
    await runScenario("login-account-lock", {
        RATE_LIMIT_LOGIN_PAIR_MAX: "100",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "3",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    });
});

test("untrusted forwarding headers cannot spoof the login IP bucket", { timeout: 120000 }, async () => {
    await runScenario("login-ip-and-spoofing", {
        RATE_LIMIT_LOGIN_PAIR_MAX: "1000",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_MAX: "3",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    });
});

test("trusted proxy hops isolate clients by forwarded address", { timeout: 120000 }, async () => {
    await runScenario("trusted-proxy-isolation", {
        TRUST_PROXY: "1",
        RATE_LIMIT_LOGIN_PAIR_MAX: "1000",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_MAX: "1",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    });
});

test("duplicate registration responses preserve identifier-specific messages", { timeout: 120000 }, async () => {
    await runScenario("registration-duplicate-responses", {
        RATE_LIMIT_REGISTER_IP_MAX: "1000",
        RATE_LIMIT_REGISTER_IP_DAILY_MAX: "1000",
        RATE_LIMIT_REGISTER_EMAIL_MAX: "1000"
    });
});

test("registration limits repeated addresses and client IPs", { timeout: 120000 }, async () => {
    await runScenario("registration-email-limit", {
        RATE_LIMIT_REGISTER_IP_MAX: "1000",
        RATE_LIMIT_REGISTER_IP_DAILY_MAX: "1000",
        RATE_LIMIT_REGISTER_EMAIL_MAX: "1"
    });
    await runScenario("registration-ip-limit", {
        RATE_LIMIT_REGISTER_IP_MAX: "2",
        RATE_LIMIT_REGISTER_IP_DAILY_MAX: "1000",
        RATE_LIMIT_REGISTER_EMAIL_MAX: "1000"
    });
});

test("forgot-password cooldowns are per address and generic", { timeout: 120000 }, async () => {
    await runScenario("forgot-cooldown-and-isolation", {
        RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "1",
        RATE_LIMIT_FORGOT_EMAIL_MAX: "1000",
        RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_DAILY_MAX: "1000"
    });
    await runScenario("forgot-ip-limit", {
        RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "100",
        RATE_LIMIT_FORGOT_EMAIL_MAX: "1000",
        RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_MAX: "2",
        RATE_LIMIT_FORGOT_IP_DAILY_MAX: "1000"
    });
});

test("forgot-password mail-delivery failures preserve the existing response", { timeout: 120000 }, async () => {
    await runScenario("forgot-mail-delivery-failure");
});

test("account OTP issuance budgets span IPs without rotating an active OTP", { timeout: 120000 }, async () => {
    await runScenario("forgot-account-issuance-budget", {
        RATE_LIMIT_ENABLED: "false",
        TRUST_PROXY: "1",
        RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "100",
        RATE_LIMIT_FORGOT_EMAIL_MAX: "1000",
        RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_DAILY_MAX: "1000",
        RATE_LIMIT_FORGOT_ACCOUNT_ISSUANCE_DAILY_MAX: "2"
    });
    await runScenario("forgot-concurrent-issuance", {
        RATE_LIMIT_ENABLED: "false",
        TRUST_PROXY: "1",
        RATE_LIMIT_FORGOT_ACCOUNT_ISSUANCE_DAILY_MAX: "2"
    });
});

test("cumulative OTP verification failures span issued codes and client IPs", { timeout: 120000 }, async () => {
    await runScenario("reset-account-failure-budget", {
        RATE_LIMIT_ENABLED: "false",
        TRUST_PROXY: "1",
        RATE_LIMIT_RESET_EMAIL_MAX: "1000",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_RESET_IP_MAX: "1000",
        RATE_LIMIT_RESET_ACCOUNT_FAILURE_DAILY_MAX: "8"
    });
});

test("password reset errors do not reveal whether an account has a reset code", { timeout: 120000 }, async () => {
    await runScenario("reset-errors-generic", {
        RATE_LIMIT_RESET_EMAIL_MAX: "1000",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_RESET_IP_MAX: "1000",
        RATE_LIMIT_RESET_ACCOUNT_FAILURE_DAILY_MAX: "1000"
    });
});

test("successful password reset clears only the cumulative failure budget", { timeout: 120000 }, async () => {
    await runScenario("reset-success-clears-account-failures", {
        TRUST_PROXY: "1",
        RATE_LIMIT_RESET_EMAIL_MAX: "1000",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_RESET_IP_MAX: "1000",
        RATE_LIMIT_RESET_ACCOUNT_FAILURE_DAILY_MAX: "8"
    });
});

test("reset verification survives OTP cycling and resets hourly on success", { timeout: 120000 }, async () => {
    await runScenario("reset-otp-cycling", {
        RATE_LIMIT_RESET_EMAIL_MAX: "3",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_RESET_IP_MAX: "1000"
    });
    await runScenario("reset-success-resets-hourly", {
        RATE_LIMIT_RESET_EMAIL_MAX: "1",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_RESET_IP_MAX: "1000"
    });
    await runScenario("reset-daily-cap", {
        RATE_LIMIT_RESET_EMAIL_MAX: "1000",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1",
        RATE_LIMIT_RESET_IP_MAX: "1000"
    });
});

test("one password reset OTP is limited to five verification attempts", { timeout: 120000 }, async () => {
    await runScenario("reset-per-otp-attempt-limit", {
        RATE_LIMIT_RESET_EMAIL_MAX: "1000",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_RESET_IP_MAX: "1000"
    });
});

test("email-change verification resists OTP cycling and isolates users", { timeout: 120000 }, async () => {
    await runScenario("email-change-verify-cycling", {
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "2",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "1000"
    });
});

test("email-change target daily caps isolate addresses", { timeout: 120000 }, async () => {
    await runScenario("email-change-target-daily", {
        RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "1",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "1000"
    });
});

test("login IP daily cap throttles attempts from one IP", { timeout: 120000 }, async () => {
    await runScenario("login-ip-daily-limit", {
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "3",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_PAIR_MAX: "1000",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000"
    });
});

test("registration IP daily cap throttles registrations from one IP", { timeout: 120000 }, async () => {
    await runScenario("registration-ip-daily-limit", {
        RATE_LIMIT_REGISTER_IP_DAILY_MAX: "2",
        RATE_LIMIT_REGISTER_IP_MAX: "1000",
        RATE_LIMIT_REGISTER_EMAIL_MAX: "1000"
    });
});

test("forgot email hourly cap throttles repeated addresses", { timeout: 120000 }, async () => {
    await runScenario("forgot-email-hourly-limit", {
        RATE_LIMIT_FORGOT_EMAIL_MAX: "2",
        RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "100",
        RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_DAILY_MAX: "1000"
    });
});

test("forgot email daily cap throttles repeated addresses", { timeout: 120000 }, async () => {
    await runScenario("forgot-email-daily-limit", {
        RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "2",
        RATE_LIMIT_FORGOT_EMAIL_MAX: "1000",
        RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "100",
        RATE_LIMIT_FORGOT_IP_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_DAILY_MAX: "1000"
    });
});

test("forgot IP daily cap throttles one IP", { timeout: 120000 }, async () => {
    await runScenario("forgot-ip-daily-limit", {
        RATE_LIMIT_FORGOT_IP_DAILY_MAX: "2",
        RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX: "100",
        RATE_LIMIT_FORGOT_EMAIL_MAX: "1000",
        RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX: "1000",
        RATE_LIMIT_FORGOT_IP_MAX: "1000"
    });
});

test("reset IP hourly cap throttles attempts from one IP", { timeout: 120000 }, async () => {
    await runScenario("reset-ip-hourly-limit", {
        RATE_LIMIT_RESET_IP_MAX: "2",
        RATE_LIMIT_RESET_EMAIL_MAX: "1000",
        RATE_LIMIT_RESET_EMAIL_DAILY_MAX: "1000"
    });
});

test("email-change IP hourly cap throttles requests from one IP", { timeout: 120000 }, async () => {
    await runScenario("email-change-ip-hourly-limit", {
        RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "2",
        RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "1000"
    });
});

test("email-change user daily cap throttles one user", { timeout: 120000 }, async () => {
    await runScenario("email-change-user-daily-limit", {
        RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "2",
        RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "1000"
    });
});

test("email-change verify IP cap throttles verification attempts", { timeout: 120000 }, async () => {
    await runScenario("email-change-verify-ip-limit", {
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "2",
        RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "1000"
    });
});

test("email-change cooldown and hourly controls are enforced", { timeout: 120000 }, async () => {
    await runScenario("email-change-cooldown-and-hourly", {
        RATE_LIMIT_EMAIL_CHANGE_IP_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX: "1000",
        RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX: "1000",
        EMAIL_CHANGE_COOLDOWN_SECONDS: "1",
        EMAIL_CHANGE_MAX_PER_HOUR: "2"
    });
});

test("cleanup removes only expired rate-limit counters", { timeout: 120000 }, async () => {
    await runScenario("cleanup-only-rate-limit-counters");
});

test("limiter storage failures fail closed with 503", { timeout: 120000 }, async () => {
    await runScenario("limiter-database-failure", {
        RATE_LIMIT_LOGIN_PAIR_MAX: "1000",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    });
});

test("fixed windows expire and expose a retry delay", { timeout: 120000 }, async () => {
    await runScenario("window-expiry");
});

test("concurrent login failures never exceed the pair limit", { timeout: 120000 }, async () => {
    await runScenario("concurrent-login", {
        RATE_LIMIT_LOGIN_PAIR_MAX: "5",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    });
});

test("login counters persist across a process restart", { timeout: 120000 }, async () => {
    const scenarioDirectory = await createScenarioDirectory();
    const env = {
        ...baseEnvironment(scenarioDirectory),
        RATE_LIMIT_LOGIN_PAIR_MAX: "2",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_MAX: "1000",
        RATE_LIMIT_LOGIN_IP_DAILY_MAX: "1000"
    };

    try {
        await spawnWorker(scenarioDirectory, "restart-persistence", {
            ...env,
            RATE_LIMIT_PHASE: "seed"
        });
        await spawnWorker(scenarioDirectory, "restart-persistence", {
            ...env,
            RATE_LIMIT_PHASE: "check"
        });
    } finally {
        await fs.promises.rm(scenarioDirectory, {
            recursive: true,
            force: true
        });
    }
});