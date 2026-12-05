const { spawn } = require("node:child_process");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assertSafeDatabasePath = require("./helpers/database-path-safety");

const backendRoot = path.resolve(__dirname, "..");
const repositoryRoot = path.resolve(backendRoot, "..");
const realDatabasePath = path.join(backendRoot, "database", "database.db");

const sha256 = (value) =>
    crypto.createHash("sha256").update(value).digest("hex");

const hashFile = (filePath) => sha256(fs.readFileSync(filePath));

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
    const headDatabase = execFileSync(
        "git",
        ["show", "HEAD:backend/database/database.db"],
        { cwd: repositoryRoot, encoding: null, maxBuffer: 8 * 1024 * 1024 }
    );
    const headHash = sha256(headDatabase);
    const beforeHash = hashFile(realDatabasePath);
    const tempRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "homi-backend-test-run-")
    );
    const fallbackDatabasePath = path.join(tempRoot, "test-default.db");

    let suiteResult = { code: 1, signal: null };
    let suiteError = null;
    let afterHash = null;
    let cleanupError = null;

    try {
        assertSafeDatabasePath(
            fallbackDatabasePath,
            tempRoot,
            realDatabasePath
        );

        const env = {
            ...process.env,
            NODE_ENV: "test",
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
            afterHash = hashFile(realDatabasePath);
        } catch (error) {
            suiteError = suiteError || error;
            console.error("Unable to hash the real database after tests:", error.message);
        }

        console.log(`HEAD_DATABASE_SHA256=${headHash}`);
        console.log(`REAL_DATABASE_SHA256_BEFORE=${beforeHash}`);
        console.log(`PRE_EXISTING_DATABASE_DIFFERS_FROM_HEAD=${beforeHash !== headHash}`);
        console.log(`REAL_DATABASE_SHA256_AFTER=${afterHash || "unavailable"}`);
        console.log(
            `REAL_DATABASE_CHANGED_DURING_TESTS=${afterHash !== null && afterHash !== beforeHash}`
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
        afterHash === null ||
        afterHash !== beforeHash
    ) {
        process.exitCode = 1;
    }
};

main().catch((error) => {
    console.error("Safe test runner failed:", error.stack || error);
    process.exitCode = 1;
});
