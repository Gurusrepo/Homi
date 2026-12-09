const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    loadEmailConfig,
    DEFAULTS,
    deriveOutboxKey,
    resetEmailConfigForTests
} = require("../services/emailConfig");

const {
    assertCryptoReady,
    encryptBody,
    decryptBody
} = require("../services/emailService");

const validEnv = (overrides = {}) => ({
    NODE_ENV: "test",
    OTP_SECRET: "otp-secret-".repeat(4),
    JWT_SECRET: "jwt-secret-".repeat(4),
    EMAIL_USER: "homi@example.test",
    EMAIL_PASS: "email-password",
    ...overrides
});

const expectConfigError = (env, matcher) => {
    assert.throws(
        () => loadEmailConfig(env),
        (error) => {
            assert.equal(error.code, "EMAIL_CONFIG_INVALID");
            assert.ok(Array.isArray(error.details));
            if (matcher) {
                assert.ok(
                    error.details.some((detail) => matcher.test(detail)),
                    `expected an error matching ${matcher}, got: ${error.details.join(" | ")}`
                );
            }
            return true;
        }
    );
};

test("applies the documented defaults when optional variables are absent", () => {
    const config = loadEmailConfig(validEnv());

    assert.equal(config.featureEnabled, true);
    assert.equal(config.otp.ttlSeconds, 600);
    assert.equal(config.otp.maxAttempts, 5);
    assert.equal(config.otp.cooldownSeconds, 60);
    assert.equal(config.otp.maxPerHour, 3);
    assert.equal(config.otp.passwordMaxFailures, 5);
    assert.equal(config.otp.passwordWindowSeconds, 900);
    assert.equal(config.otp.passwordLockSeconds, 900);
    assert.equal(config.notice.maxPerDay, 2);
    assert.equal(config.outbox.pollMs, 2000);
    assert.equal(config.outbox.maxAttempts, DEFAULTS.outboxMaxAttempts);
    assert.equal(config.outbox.maxAttempts, 3);
    assert.equal(config.outbox.leaseMs, 60000);
    assert.equal(config.outbox.shutdownTimeoutMs, 10000);
    assert.equal(config.outbox.concurrency, 1);
    assert.equal(config.smtp.connectionTimeoutMs, 10000);
    assert.equal(config.smtp.greetingTimeoutMs, 10000);
    assert.equal(config.smtp.socketTimeoutMs, 20000);
    assert.equal(config.http.shutdownTimeoutMs, 10000);
    assert.equal(config.transport.kind, "smtp");
});

test("rejects a non-integer numeric value instead of falling back", () => {
    expectConfigError(
        validEnv({ EMAIL_CHANGE_OTP_TTL_SECONDS: "abc" }),
        /EMAIL_CHANGE_OTP_TTL_SECONDS/
    );
});

test("rejects a float and an out-of-range integer", () => {
    expectConfigError(
        validEnv({ EMAIL_CHANGE_MAX_ATTEMPTS: "3.5" }),
        /EMAIL_CHANGE_MAX_ATTEMPTS/
    );
    expectConfigError(
        validEnv({ EMAIL_OUTBOX_MAX_ATTEMPTS: "9" }),
        /EMAIL_OUTBOX_MAX_ATTEMPTS/
    );
});

test("rejects an invalid boolean", () => {
    expectConfigError(
        validEnv({ EMAIL_CHANGE_ENABLED: "yes" }),
        /EMAIL_CHANGE_ENABLED/
    );
});

test("rejects a lease shorter than the SMTP timeout budget", () => {
    expectConfigError(
        validEnv({ EMAIL_OUTBOX_LEASE_MS: "30000" }),
        /EMAIL_OUTBOX_LEASE_MS/
    );
});

test("rejects a shutdown timeout longer than the lease", () => {
    expectConfigError(
        validEnv({
            EMAIL_OUTBOX_LEASE_MS: "60000",
            EMAIL_OUTBOX_SHUTDOWN_TIMEOUT_MS: "90000"
        }),
        /EMAIL_OUTBOX_SHUTDOWN_TIMEOUT_MS/
    );
});

test("rejects a retry horizon that outlives the OTP lifetime", () => {
    expectConfigError(
        validEnv({
            EMAIL_CHANGE_OTP_TTL_SECONDS: "60",
            EMAIL_OUTBOX_MAX_ATTEMPTS: "5"
        }),
        /EMAIL_OUTBOX_MAX_ATTEMPTS/
    );
});

test("rejects an unknown transport and capture in production", () => {
    expectConfigError(
        validEnv({ HOMI_EMAIL_TRANSPORT: "carrier-pigeon" }),
        /HOMI_EMAIL_TRANSPORT/
    );
    expectConfigError(
        validEnv({
            NODE_ENV: "production",
            HOMI_EMAIL_TRANSPORT: "capture",
            HOMI_EMAIL_CAPTURE_FILE: "capture.ndjson"
        }),
        /HOMI_EMAIL_TRANSPORT/
    );
});

test("requires a capture file that lives inside the scenario root", () => {
    expectConfigError(
        validEnv({ HOMI_EMAIL_TRANSPORT: "capture" }),
        /HOMI_EMAIL_CAPTURE_FILE/
    );

    expectConfigError(
        validEnv({
            HOMI_EMAIL_TRANSPORT: "capture",
            HOMI_EMAIL_CAPTURE_FILE: "capture.ndjson",
            HOMI_SCENARIO_TEMP_ROOT: "C:\\elsewhere"
        }),
        /HOMI_EMAIL_CAPTURE_FILE/
    );
});

test("requires a strong OTP secret distinct from the JWT secret", () => {
    expectConfigError(
        validEnv({ OTP_SECRET: undefined }),
        /OTP_SECRET/
    );
    expectConfigError(
        validEnv({ OTP_SECRET: "short" }),
        /OTP_SECRET/
    );

    const shared = "shared-secret-".repeat(4);
    expectConfigError(
        validEnv({ OTP_SECRET: shared, JWT_SECRET: shared }),
        /OTP_SECRET/
    );
});

test("requires email credentials when the feature is enabled", () => {
    expectConfigError(
        validEnv({ EMAIL_USER: undefined }),
        /EMAIL_USER/
    );
    expectConfigError(
        validEnv({ EMAIL_PASS: undefined }),
        /EMAIL_PASS/
    );
    expectConfigError(
        validEnv({ EMAIL_USER: "not-an-address" }),
        /EMAIL_USER/
    );
});

test("aggregates every problem without leaking secret values", () => {
    const secret = "super-secret-value-that-must-not-appear";
    try {
        loadEmailConfig(
            validEnv({
                OTP_SECRET: secret,
                JWT_SECRET: secret,
                EMAIL_CHANGE_OTP_TTL_SECONDS: "nope",
                EMAIL_OUTBOX_MAX_ATTEMPTS: "0"
            })
        );
        assert.fail("expected configuration validation to throw");
    } catch (error) {
        assert.equal(error.code, "EMAIL_CONFIG_INVALID");
        assert.ok(error.details.length >= 2);
        assert.equal(error.message.includes(secret), false);
        for (const detail of error.details) {
            assert.equal(detail.includes(secret), false);
        }
    }
});

test("derives a 32-byte AES key from the OTP secret", () => {
    const key = deriveOutboxKey(validEnv().OTP_SECRET);
    assert.equal(key.length, 32);

    const again = deriveOutboxKey(validEnv().OTP_SECRET);
    assert.deepEqual(key, again);

    const other = deriveOutboxKey("another-secret");
    assert.notDeepEqual(key, other);
});

const withValidProcessEnv = (work) => {
    const keys = Object.keys(validEnv());
    const previous = {};
    for (const key of keys) {
        previous[key] = process.env[key];
    }
    Object.assign(process.env, validEnv());
    resetEmailConfigForTests();

    try {
        return work();
    } finally {
        for (const key of keys) {
            if (previous[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = previous[key];
            }
        }
        resetEmailConfigForTests();
    }
};

test("encryption self-test round-trips a probe value", () => {
    withValidProcessEnv(() => {
        assert.equal(assertCryptoReady(), true);

        const encrypted = encryptBody("homi-outbox-probe");
        assert.equal(decryptBody(encrypted), "homi-outbox-probe");
        assert.notDeepEqual(encrypted.ciphertext, Buffer.from("homi-outbox-probe"));
    });
});

test("encryption self-test fails hard when decryption is unavailable", () => {
    const crypto = require("node:crypto");
    const original = crypto.createDecipheriv;

    withValidProcessEnv(() => {
        crypto.createDecipheriv = () => {
            throw new Error("cipher unavailable");
        };

        try {
            assert.throws(() => assertCryptoReady(), /cipher unavailable/);
        } finally {
            crypto.createDecipheriv = original;
        }
    });
});
