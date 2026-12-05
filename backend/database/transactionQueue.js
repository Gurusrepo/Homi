const DEFAULT_QUEUE_TIMEOUT_MS =
    Number(process.env.DB_QUEUE_TIMEOUT_MS) > 0
        ? Number(process.env.DB_QUEUE_TIMEOUT_MS)
        : 5000;

const DEFAULT_MAX_QUEUE_DEPTH =
    Number(process.env.DB_QUEUE_MAX_DEPTH) > 0
        ? Number(process.env.DB_QUEUE_MAX_DEPTH)
        : 100;

class QueueTimeoutError extends Error {
    constructor(timeoutMs) {
        super(`Database queue wait exceeded ${timeoutMs}ms`);
        this.name = "QueueTimeoutError";
        this.code = "QUEUE_TIMEOUT";
    }
}

class QueueOverflowError extends Error {
    constructor(maxDepth) {
        super(`Database queue is full (${maxDepth} waiting)`);
        this.name = "QueueOverflowError";
        this.code = "QUEUE_OVERFLOW";
    }
}

class TransactionRollbackError extends Error {
    constructor(originalError, rollbackError) {
        super("Database transaction rollback failed");
        this.name = "TransactionRollbackError";
        this.code = "TRANSACTION_ROLLBACK_FAILED";
        this.originalError = originalError;
        this.rollbackError = rollbackError;
    }
}

const queue = [];
let active = false;

const createLabelStats = () => ({
    count: 0,
    totalWaitMs: 0,
    maxWaitMs: 0
});

const stats = {
    enqueued: 0,
    executed: 0,
    timedOut: 0,
    overflowed: 0,
    currentDepth: 0,
    maxDepth: 0,
    totalWaitMs: 0,
    maxWaitMs: 0,
    byLabel: {}
};

const recordWait = (label, waitMs) => {
    stats.totalWaitMs += waitMs;
    if (waitMs > stats.maxWaitMs) {
        stats.maxWaitMs = waitMs;
    }

    if (!stats.byLabel[label]) {
        stats.byLabel[label] = createLabelStats();
    }

    const labelStats = stats.byLabel[label];
    labelStats.count += 1;
    labelStats.totalWaitMs += waitMs;
    if (waitMs > labelStats.maxWaitMs) {
        labelStats.maxWaitMs = waitMs;
    }
};

const scheduleNext = () => {
    if (active) {
        return;
    }

    const entry = queue.shift();
    if (!entry) {
        return;
    }

    active = true;
    stats.currentDepth = queue.length;

    if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
    }

    recordWait(entry.label, Date.now() - entry.enqueuedAt);

    Promise.resolve()
        .then(() => entry.task())
        .then(entry.resolve, entry.reject)
        .finally(() => {
            active = false;
            stats.executed += 1;
            scheduleNext();
        });
};

const runExclusive = (task, options = {}) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
    const maxQueueDepth = options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    const label = options.label || "operation";

    return new Promise((resolve, reject) => {
        if (queue.length >= maxQueueDepth) {
            stats.overflowed += 1;
            reject(new QueueOverflowError(maxQueueDepth));
            return;
        }

        const entry = {
            task,
            resolve,
            reject,
            label,
            enqueuedAt: Date.now(),
            timer: null
        };

        if (timeoutMs > 0) {
            entry.timer = setTimeout(() => {
                const index = queue.indexOf(entry);
                if (index === -1) {
                    return;
                }

                queue.splice(index, 1);
                stats.currentDepth = queue.length;
                stats.timedOut += 1;
                reject(new QueueTimeoutError(timeoutMs));
            }, timeoutMs);
        }

        queue.push(entry);
        stats.enqueued += 1;
        stats.currentDepth = queue.length;
        if (queue.length > stats.maxDepth) {
            stats.maxDepth = queue.length;
        }

        scheduleNext();
    });
};

const withTransaction = async (getDb, work, options = {}) => {
    return runExclusive(async () => {
        const db = await getDb();
        let transactionStarted = false;

        try {
            await db.exec("BEGIN IMMEDIATE;");
            transactionStarted = true;

            const controls = {
                commit: async () => {
                    if (!transactionStarted) {
                        return;
                    }

                    await db.exec("COMMIT;");
                    transactionStarted = false;
                },
                rollback: async () => {
                    if (!transactionStarted) {
                        return;
                    }

                    await db.exec("ROLLBACK;");
                    transactionStarted = false;
                }
            };

            const result = await work(db, controls);

            if (transactionStarted) {
                await db.exec("COMMIT;");
                transactionStarted = false;
            }

            return result;
        } catch (error) {
            if (transactionStarted) {
                try {
                    await db.exec("ROLLBACK;");
                    transactionStarted = false;
                } catch (rollbackError) {
                    if (typeof options.onRollbackFailure === "function") {
                        await options.onRollbackFailure(
                            db,
                            rollbackError,
                            error
                        );
                    }

                    throw new TransactionRollbackError(error, rollbackError);
                }
            }

            throw error;
        }
    }, { ...options, label: "transaction" });
};

const isTransactionConflict = (error) => {
    if (!error || typeof error.message !== "string") {
        return false;
    }

    return (
        error.code === "QUEUE_TIMEOUT" ||
        error.code === "QUEUE_OVERFLOW" ||
        error.message.includes("SQLITE_BUSY") ||
        error.message.includes(
            "cannot start a transaction within a transaction"
        )
    );
};

const getQueueStats = () => ({
    ...stats,
    byLabel: Object.fromEntries(
        Object.entries(stats.byLabel).map(([label, value]) => [
            label,
            { ...value }
        ])
    )
});

const resetQueueStats = () => {
    stats.enqueued = 0;
    stats.executed = 0;
    stats.timedOut = 0;
    stats.overflowed = 0;
    stats.currentDepth = queue.length;
    stats.maxDepth = 0;
    stats.totalWaitMs = 0;
    stats.maxWaitMs = 0;
    stats.byLabel = {};
};

module.exports = {
    runExclusive,
    withTransaction,
    isTransactionConflict,
    getQueueStats,
    resetQueueStats,
    QueueTimeoutError,
    QueueOverflowError,
    TransactionRollbackError,
    DEFAULT_QUEUE_TIMEOUT_MS,
    DEFAULT_MAX_QUEUE_DEPTH
};
