const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_DB_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), `homi-queue-test-${process.pid}-`)
);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "database.db");

process.env.DATABASE_PATH = TEST_DB_PATH;
process.env.DB_QUEUE_TIMEOUT_MS = "10000";
process.env.DB_QUEUE_MAX_DEPTH = "100";

const initializedb = require("../database/database");
const {
    resetQueueStats,
    getQueueStats,
    QueueTimeoutError,
    QueueOverflowError
} = require("../database/transactionQueue");

after(async () => {
    try {
        const db = await initializedb();
        await db.close();
    } finally {
        fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
    }
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

test("serialises concurrent transactions on the shared connection", async () => {
    resetQueueStats();

    const db = await initializedb();
    await db.run(
        "CREATE TABLE IF NOT EXISTS queue_serial_test (id INTEGER PRIMARY KEY, value TEXT)"
    );
    await db.run("DELETE FROM queue_serial_test");

    const initial = await db.get(
        "SELECT COUNT(*) AS count FROM queue_serial_test"
    );
    assert.equal(initial.count, 0);

    let inFlight = 0;
    let maxInFlight = 0;

    const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
            initializedb.withTransaction(async (raw) => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);

                await raw.run(
                    "INSERT INTO queue_serial_test (value) VALUES (?)",
                    [`tx-${index}`]
                );

                // Yield so a broken implementation would interleave here.
                await new Promise((resolve) => setImmediate(resolve));

                inFlight -= 1;
                return index;
            })
        )
    );

    assert.equal(maxInFlight, 1, "transactions must never overlap");
    assert.deepEqual(
        [...results].sort((left, right) => left - right),
        [0, 1, 2, 3, 4, 5, 6, 7]
    );

    const rows = await db.all(
        "SELECT id, value FROM queue_serial_test ORDER BY id"
    );
    assert.deepEqual(
        rows.map((row) => row.value),
        ["tx-0", "tx-1", "tx-2", "tx-3", "tx-4", "tx-5", "tx-6", "tx-7"]
    );

    const stats = getQueueStats();
    assert.equal(stats.byLabel.transaction.count, 8);
});

test("reads wait until the active transaction commits", async () => {
    const db = await initializedb();
    await db.run(
        "CREATE TABLE IF NOT EXISTS queue_read_test (id INTEGER PRIMARY KEY, value TEXT)"
    );
    await db.run("DELETE FROM queue_read_test");

    let releaseTransaction;
    let signalStarted;
    const gate = new Promise((resolve) => {
        releaseTransaction = resolve;
    });
    const started = new Promise((resolve) => {
        signalStarted = resolve;
    });

    const transaction = initializedb.withTransaction(async (raw) => {
        await raw.run(
            "INSERT INTO queue_read_test (value) VALUES ('inside')"
        );
        signalStarted();
        await gate;
    });

    await started;

    const readPromise = db.get(
        "SELECT COUNT(*) AS count FROM queue_read_test"
    );

    let readSettled = false;
    readPromise.finally(() => {
        readSettled = true;
    });

    await tick();
    assert.equal(
        readSettled,
        false,
        "the read must not run while the transaction is open"
    );

    releaseTransaction();
    await transaction;

    const row = await readPromise;
    assert.equal(row.count, 1);
});

test("queued autocommit writes are not swallowed by an open transaction", async () => {
    const db = await initializedb();
    await db.run(
        "CREATE TABLE IF NOT EXISTS queue_isolation_test (id INTEGER PRIMARY KEY, value TEXT)"
    );
    await db.run("DELETE FROM queue_isolation_test");

    let releaseTransaction;
    let signalStarted;
    const gate = new Promise((resolve) => {
        releaseTransaction = resolve;
    });
    const started = new Promise((resolve) => {
        signalStarted = resolve;
    });

    const transaction = initializedb.withTransaction(async (raw) => {
        await raw.run(
            "INSERT INTO queue_isolation_test (value) VALUES ('inside')"
        );
        signalStarted();
        await gate;
        throw new Error("forced rollback");
    });

    await started;

    const outsideWrite = db.run(
        "INSERT INTO queue_isolation_test (value) VALUES ('outside')"
    );

    releaseTransaction();
    await assert.rejects(transaction, /forced rollback/);
    await outsideWrite;

    const rows = await db.all(
        "SELECT value FROM queue_isolation_test ORDER BY id"
    );
    assert.deepEqual(
        rows.map((row) => row.value),
        ["outside"],
        "the queued write must commit separately from the rolled-back transaction"
    );
});

test("transaction errors roll back every write", async () => {
    const db = await initializedb();
    await db.run(
        "CREATE TABLE IF NOT EXISTS queue_rollback_test (id INTEGER PRIMARY KEY, value TEXT)"
    );
    await db.run("DELETE FROM queue_rollback_test");

    await assert.rejects(
        initializedb.withTransaction(async (raw) => {
            await raw.run(
                "INSERT INTO queue_rollback_test (value) VALUES ('rolled-back')"
            );
            throw new Error("boom");
        }),
        /boom/
    );

    const row = await db.get(
        "SELECT COUNT(*) AS count FROM queue_rollback_test"
    );
    assert.equal(row.count, 0);
});

test("rollback() discards writes even when the callback returns", async () => {
    const db = await initializedb();
    await db.run(
        "CREATE TABLE IF NOT EXISTS queue_explicit_rollback_test (id INTEGER PRIMARY KEY, value TEXT)"
    );
    await db.run("DELETE FROM queue_explicit_rollback_test");

    const result = await initializedb.withTransaction(
        async (raw, { rollback }) => {
            await raw.run(
                "INSERT INTO queue_explicit_rollback_test (value) VALUES ('discarded')"
            );
            await rollback();
            return "handled";
        }
    );

    assert.equal(result, "handled");

    const row = await db.get(
        "SELECT COUNT(*) AS count FROM queue_explicit_rollback_test"
    );
    assert.equal(row.count, 0);
});

test("queue wait is bounded by the configured timeout", async () => {
    let releaseTransaction;
    let signalStarted;
    const gate = new Promise((resolve) => {
        releaseTransaction = resolve;
    });
    const started = new Promise((resolve) => {
        signalStarted = resolve;
    });

    const active = initializedb.withTransaction(async () => {
        signalStarted();
        await gate;
    });

    await started;

    await assert.rejects(
        initializedb.withTransaction(async () => {}, { timeoutMs: 50 }),
        (error) =>
            error instanceof QueueTimeoutError &&
            error.code === "QUEUE_TIMEOUT"
    );

    releaseTransaction();
    await active;
});

test("queue depth overflow is rejected instead of waiting forever", async () => {
    let releaseTransaction;
    let signalStarted;
    const gate = new Promise((resolve) => {
        releaseTransaction = resolve;
    });
    const started = new Promise((resolve) => {
        signalStarted = resolve;
    });

    const active = initializedb.withTransaction(async () => {
        signalStarted();
        await gate;
    });

    await started;

    const waiting = initializedb.withTransaction(async () => {}, {
        maxQueueDepth: 1
    });

    await assert.rejects(
        initializedb.withTransaction(async () => {}, { maxQueueDepth: 1 }),
        (error) =>
            error instanceof QueueOverflowError &&
            error.code === "QUEUE_OVERFLOW"
    );

    releaseTransaction();
    await active;
    await waiting;
});

test("close waits for the active transaction instead of interrupting it", async () => {
    const db = await initializedb();
    await db.run(
        "CREATE TABLE IF NOT EXISTS queue_close_test (id INTEGER PRIMARY KEY, value TEXT)"
    );
    await db.run("DELETE FROM queue_close_test");

    let releaseTransaction;
    let signalStarted;
    const gate = new Promise((resolve) => {
        releaseTransaction = resolve;
    });
    const started = new Promise((resolve) => {
        signalStarted = resolve;
    });

    const transaction = initializedb.withTransaction(async (raw) => {
        await raw.run(
            "INSERT INTO queue_close_test (value) VALUES ('committed')"
        );
        signalStarted();
        await gate;
    });

    await started;

    const closePromise = db.close();
    let closeSettled = false;
    closePromise.then(
        () => {
            closeSettled = true;
        },
        () => {
            closeSettled = true;
        }
    );

    await tick();
    assert.equal(
        closeSettled,
        false,
        "close must wait for the active transaction to finish"
    );

    releaseTransaction();
    await transaction;
    await closePromise;

    const reopened = await initializedb();
    const row = await reopened.get(
        "SELECT COUNT(*) AS count FROM queue_close_test"
    );
    assert.equal(row.count, 1);
});

test("close is idempotent and a closed database reopens cleanly", async () => {
    const db = await initializedb();
    await db.close();
    await db.close();

    const reopened = await initializedb();
    const row = await reopened.get("SELECT 1 AS ok");
    assert.equal(row.ok, 1);
});
