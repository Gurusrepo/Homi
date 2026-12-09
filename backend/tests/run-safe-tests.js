const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assertSafeDatabasePath = require("./helpers/database-path-safety");

const backendRoot = path.resolve(__dirname, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");

const sha256 = (value) =>
    crypto.createHash("sha256").update(value).digest("hex");

const hashFile = (filePath) => sha256(fs.readFileSync(filePath));

// Existing integration scenarios exercise authentication, email-change and
// booking workflows rather than throttling. Keep their rate-limit ceilings
// far above the number of requests they make; the dedicated rate-limit
// scenarios set explicit low limits in their own child environment.
const RELAXED_RATE_LIMITS = {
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

const runTestSuite = (env) =>
    new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--test"], {
            cwd: backendRoot,
            env,
            stdio: "inherit"
        });

        child.once("error", reject);
        child.once("exit", (code, signal) => {
            resolve({ code: code === null ? 1 : code, signal });
        });
    });

const main = async () => {
    const realDatabasePresentBefore = fs.existsSync(realDatabasePath);
    const beforeHash = realDatabasePresentBefore
        ? hashFile(realDatabasePath)
        : null;
    const tempRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "homi-backend-test-run-")
    );
    const fallbackDatabasePath = path.join(tempRoot, "test-default.db");

    let suiteResult = { code: 1, signal: null };
    let suiteError = null;
    let afterHash = null;
    let realDatabasePresentAfter = realDatabasePresentBefore;
    let realDatabaseChanged = false;
    let cleanupError = null;

    try {
        assertSafeDatabasePath(
            fallbackDatabasePath,
            tempRoot,
            realDatabasePath
        );

        const env = {
            ...process.env,
            ...RELAXED_RATE_LIMITS,
            NODE_ENV: "test",
            HOMI_RATE_LIMIT_TEST_MODE: "1",
            RATE_LIMIT_SECRET: crypto.randomBytes(32).toString("base64url"),
            DATABASE_PATH: fallbackDatabasePath,
            HOMI_TEST_TEMP_ROOT: tempRoot
        };

        try {
            suiteResult = await runTestSuite(env);
        } catch (error) {
            suiteError = error;
            console.error("Unable to start the test suite:", error.message);
        }
    } finally {
        try {
            realDatabasePresentAfter = fs.existsSync(realDatabasePath);

            if (realDatabasePresentBefore && realDatabasePresentAfter) {
                afterHash = hashFile(realDatabasePath);
                realDatabaseChanged = afterHash !== beforeHash;
            } else if (realDatabasePresentBefore || realDatabasePresentAfter) {
                // The real database appeared or disappeared while tests ran.
                realDatabaseChanged = true;

                if (realDatabasePresentAfter) {
                    afterHash = hashFile(realDatabasePath);
                }
            }
        } catch (error) {
            suiteError = suiteError || error;
            realDatabaseChanged = true;
            console.error(
                "Unable to verify the real database after tests:",
                error.message
            );
        }

        console.log(
            `REAL_DATABASE_PRESENT=${realDatabasePresentBefore ? "true" : "false"}`
        );
        console.log(
            `REAL_DATABASE_PRESENT_AFTER=${realDatabasePresentAfter ? "true" : "false"}`
        );
        console.log(`REAL_DATABASE_SHA256_BEFORE=${beforeHash || "unavailable"}`);
        console.log(`REAL_DATABASE_SHA256_AFTER=${afterHash || "unavailable"}`);
        console.log(
            `REAL_DATABASE_CHANGED_DURING_TESTS=${realDatabaseChanged}`
        );

        try {
            await fs.promises.rm(tempRoot, { recursive: true, force: true });
        } catch (error) {
            cleanupError = error;
            console.error("Unable to remove the test run directory:", error.message);
        }
    }

    if (
        suiteError ||
        cleanupError ||
        suiteResult.code !== 0 ||
        realDatabaseChanged
    ) {
        process.exitCode = 1;
    }
};

main().catch((error) => {
    console.error("Safe test runner failed:", error.stack || error);
    process.exitCode = 1;
});
