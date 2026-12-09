const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    DEFAULTS,
    TEST_SECRET,
    loadRateLimitConfig,
    loadTestRateLimitConfig,
    parseTrustProxy
} = require("../services/rateLimitConfig");
const {
    consume,
    createRule,
    subjectHash
} = require("../services/rateLimitService");
const {
    normalizeRecoveryEmail
} = require("../controllers/usercontrollers");

const generatedSecret = () => crypto.randomBytes(32).toString("base64url");

const validEnv = (overrides = {}) => ({
    NODE_ENV: "test",
    HOMI_RATE_LIMIT_TEST_MODE: "1",
    RATE_LIMIT_SECRET: generatedSecret(),
    ...overrides
});

test("rate-limit configuration applies the documented defaults", () => {
    const config = loadTestRateLimitConfig({
        NODE_ENV: "test",
        HOMI_RATE_LIMIT_TEST_MODE: "1"
    });

    assert.equal(config.enabled, true);
    assert.equal(config.secret, TEST_SECRET);
    assert.equal(config.login.pairMax, 5);
    assert.equal(config.login.accountMax, 30);
    assert.equal(config.login.ipMax, 30);
    assert.equal(config.login.ipDailyMax, 200);
    assert.equal(config.register.ipMax, 5);
    assert.equal(config.register.ipDailyMax, 20);
    assert.equal(config.register.emailMax, 3);
    assert.equal(config.forgot.emailCooldownMax, 1);
    assert.equal(config.forgot.emailMax, 3);
    assert.equal(config.forgot.emailDailyMax, 10);
    assert.equal(config.forgot.accountIssuanceDailyMax, 5);
    assert.equal(config.forgot.ipMax, 10);
    assert.equal(config.forgot.ipDailyMax, 30);
    assert.equal(config.reset.emailMax, 10);
    assert.equal(config.reset.emailDailyMax, 30);
    assert.equal(config.reset.accountFailureDailyMax, 15);
    assert.equal(config.reset.ipMax, 30);
    assert.equal(config.emailChange.ipMax, 10);
    assert.equal(config.emailChange.userDailyMax, 10);
    assert.equal(config.emailChange.targetDailyMax, 10);
    assert.equal(config.emailChange.verifyUserMax, 15);
    assert.equal(config.emailChange.verifyIpMax, 30);
    assert.equal(config.retentionSeconds, DEFAULTS.retentionSeconds);
    assert.equal(
        config.cleanupIntervalSeconds,
        DEFAULTS.cleanupIntervalSeconds
    );
});

test("rate-limit configuration accepts explicit values and a separate secret", () => {
    const secret = generatedSecret();
    const config = loadRateLimitConfig(
        validEnv({
            RATE_LIMIT_ENABLED: "false",
            RATE_LIMIT_SECRET: secret,
            RATE_LIMIT_LOGIN_PAIR_MAX: "7",
            RATE_LIMIT_REGISTER_EMAIL_MAX: "4"
        })
    );

    assert.equal(config.enabled, false);
    assert.equal(config.secret, secret);
    assert.equal(config.login.pairMax, 7);
    assert.equal(config.register.emailMax, 4);
});

test("rate-limit configuration rejects a missing production secret", () => {
    assert.throws(
        () => loadRateLimitConfig({ NODE_ENV: "production" }),
        /RATE_LIMIT_SECRET must be explicitly configured in production/
    );
});

test("rate-limit configuration rejects a secret shared with JWT or OTP", () => {
    const secret = generatedSecret();

    assert.throws(
        () =>
            loadRateLimitConfig(
                validEnv({
                    RATE_LIMIT_SECRET: secret,
                    JWT_SECRET: secret
                })
            ),
        /must differ from JWT_SECRET and OTP_SECRET/
    );

    assert.throws(
        () =>
            loadRateLimitConfig(
                validEnv({
                    RATE_LIMIT_SECRET: secret,
                    OTP_SECRET: secret
                })
            ),
        /must differ from JWT_SECRET and OTP_SECRET/
    );
});

test("rate-limit configuration rejects invalid limits", () => {
    assert.throws(
        () =>
            loadRateLimitConfig(
                validEnv({ RATE_LIMIT_LOGIN_PAIR_MAX: "0" })
            ),
        /RATE_LIMIT_LOGIN_PAIR_MAX must be an integer/
    );

    assert.throws(
        () =>
            loadRateLimitConfig(
                validEnv({ RATE_LIMIT_LOGIN_IP_MAX: "many" })
            ),
        /RATE_LIMIT_LOGIN_IP_MAX must be an integer/
    );

    assert.throws(
        () =>
            loadRateLimitConfig(
                validEnv({ RATE_LIMIT_ENABLED: "sometimes" })
            ),
        /RATE_LIMIT_ENABLED must be one of/
    );
});

test("rate-limit configuration enforces canonical size and rejects short repeating patterns", () => {
    const repeatedSingleCharacter = "A".repeat(43);
    const repeatedPattern = "Ab1_cDe".repeat(7).slice(0, 43);

    for (const secret of [repeatedSingleCharacter, repeatedPattern]) {
        assert.throws(
            () =>
                loadRateLimitConfig({
                    NODE_ENV: "production",
                    RATE_LIMIT_SECRET: secret
                }),
            /canonical 43-character base64url value/
        );
    }

    assert.throws(
        () =>
            loadRateLimitConfig({
                NODE_ENV: "production",
                RATE_LIMIT_SECRET: `!${"A".repeat(42)}`
            }),
        /canonical 43-character base64url value/
    );

    const secret = generatedSecret();
    const config = loadRateLimitConfig(
        validEnv({ RATE_LIMIT_SECRET: secret })
    );
    assert.equal(config.secret, secret);
});

test("rate-limit configuration rejects the built-in test secret", () => {
    assert.throws(
        () =>
            loadRateLimitConfig(
                validEnv({ RATE_LIMIT_SECRET: TEST_SECRET })
            ),
        /built-in test secret/
    );
});

test("rate-limit configuration does not use test secret without explicit test mode", () => {
    assert.throws(
        () => loadRateLimitConfig({ NODE_ENV: "test" }),
        /at least 32 characters/
    );
});

for (const [label, testMode] of [
    ["unset", undefined],
    ["disabled", "0"],
    ["enabled", "1"]
]) {
    test(`production rejects a missing secret with test mode ${label}`, () => {
        const env = { NODE_ENV: "production" };

        if (testMode !== undefined) {
            env.HOMI_RATE_LIMIT_TEST_MODE = testMode;
        }

        assert.throws(
            () => loadRateLimitConfig(env),
            /RATE_LIMIT_SECRET must be explicitly configured in production/
        );
    });
}

test("production accepts an explicit generated-format secret when test mode is not enabled", () => {
    for (const testMode of [undefined, "0"]) {
        const env = {
            NODE_ENV: "production",
            RATE_LIMIT_SECRET: generatedSecret()
        };
        if (testMode !== undefined) {
            env.HOMI_RATE_LIMIT_TEST_MODE = testMode;
        }

        assert.equal(
            loadRateLimitConfig(env).secret,
            env.RATE_LIMIT_SECRET
        );
    }
});

test("production rejects test mode even when an explicit secret is configured", () => {
    assert.throws(
        () =>
            loadRateLimitConfig({
                NODE_ENV: "production",
                HOMI_RATE_LIMIT_TEST_MODE: "1",
                RATE_LIMIT_SECRET: generatedSecret()
            }),
        /only permitted when NODE_ENV=test/
    );
});

test("rate-limit configuration accepts test secret only in test environment with explicit test mode", () => {
    const config = loadTestRateLimitConfig({
        NODE_ENV: "test",
        HOMI_RATE_LIMIT_TEST_MODE: "1"
    });
    assert.equal(config.secret, TEST_SECRET);
});

test("normal configuration never enables the test fallback, even with test mode", () => {
    assert.throws(
        () =>
            loadRateLimitConfig({
                NODE_ENV: "test",
                HOMI_RATE_LIMIT_TEST_MODE: "1"
            }),
        /RATE_LIMIT_SECRET must be at least 32 characters/
    );
});

test("test environment requires explicit test mode to use the fallback", () => {
    for (const testMode of [undefined, "0"]) {
        const env = { NODE_ENV: "test" };
        if (testMode !== undefined) {
            env.HOMI_RATE_LIMIT_TEST_MODE = testMode;
        }

        assert.throws(
            () => loadTestRateLimitConfig(env),
            /requires NODE_ENV=test and HOMI_RATE_LIMIT_TEST_MODE=1/
        );
    }
});

test("development cannot enable the built-in test fallback", () => {
    assert.throws(
        () =>
            loadRateLimitConfig({
                NODE_ENV: "development",
                HOMI_RATE_LIMIT_TEST_MODE: "1"
            }),
        /only permitted when NODE_ENV=test/
    );
});

for (const testMode of [undefined, "0", "1"]) {
    test(`production rejects the explicitly configured test secret (mode ${testMode || "unset"})`, () => {
        const env = {
            NODE_ENV: "production",
            RATE_LIMIT_SECRET: TEST_SECRET
        };
        if (testMode !== undefined) {
            env.HOMI_RATE_LIMIT_TEST_MODE = testMode;
        }

        assert.throws(
            () => loadRateLimitConfig(env),
            /built-in test secret/
        );
    });
}

test("test environment rejects the explicitly configured test secret", () => {
    assert.throws(
        () =>
            loadRateLimitConfig({
                NODE_ENV: "test",
                HOMI_RATE_LIMIT_TEST_MODE: "1",
                RATE_LIMIT_SECRET: TEST_SECRET
            }),
        /built-in test secret/
    );
});

test("a deterministic 32-byte value passes format checks but does not prove entropy", () => {
    const predictableSecret = Buffer.from(
        Array.from({ length: 32 }, (_, index) => index)
    ).toString("base64url");
    const config = loadRateLimitConfig({
        NODE_ENV: "production",
        RATE_LIMIT_SECRET: predictableSecret
    });

    assert.equal(config.secret, predictableSecret);
});

test("trust proxy accepts only explicit hops or trusted addresses", () => {
    assert.equal(parseTrustProxy(undefined), false);
    assert.equal(parseTrustProxy(""), false);
    assert.equal(parseTrustProxy("0"), false);
    assert.equal(parseTrustProxy("false"), false);
    assert.equal(parseTrustProxy("2"), 2);
    assert.deepEqual(parseTrustProxy("127.0.0.1, 10.0.0.0/8"), [
        "127.0.0.1",
        "10.0.0.0/8"
    ]);
    assert.deepEqual(parseTrustProxy("::1"), ["::1"]);
});

test("trust proxy rejects unrestricted and malformed configurations", () => {
    assert.throws(() => parseTrustProxy("true"), /TRUST_PROXY=true/);
    assert.throws(() => parseTrustProxy("TRUE"), /TRUST_PROXY=true/);
    assert.throws(() => parseTrustProxy("11"), /hop count/);
    assert.throws(
        () => parseTrustProxy("not-an-ip"),
        /not a valid IP or CIDR/
    );
    assert.throws(
        () => parseTrustProxy("10.0.0.0/99"),
        /not a valid IP or CIDR/
    );
});

test("IP A and IP B produce independent email-limit subjects for the same email", () => {
    const subjectA = subjectHash("forgot:email", "192.0.2.1|user@example.test");
    const subjectB = subjectHash("forgot:email", "192.0.2.2|user@example.test");
    assert.notEqual(subjectA, subjectB, "subjects must differ by IP");
    assert.match(subjectA, /^[0-9a-f]{64}$/, "subject must be an HMAC digest");
    assert.match(subjectB, /^[0-9a-f]{64}$/, "subject must be an HMAC digest");
});

test("exhausting IP A's email quota does not exhaust IP B's quota", async () => {
    const now = Date.now();
    const email = `forgot-${crypto.randomBytes(8).toString("hex")}@example.test`;
    const rule = (ip) =>
        createRule(
            "forgot:email",
            subjectHash("forgot:email", `${ip}|${email}`),
            2,
            3600
        );

    // IP A: two attempts allowed, third rejected.
    const a1 = await consume({ ...rule("192.0.2.1"), now });
    assert.equal(a1.allowed, true);
    const a2 = await consume({ ...rule("192.0.2.1"), now });
    assert.equal(a2.allowed, true);
    const a3 = await consume({ ...rule("192.0.2.1"), now });
    assert.equal(a3.allowed, false);
    assert.equal(a3.hits, 3);

    // IP B: independent bucket, still allowed.
    const b1 = await consume({ ...rule("192.0.2.2"), now });
    assert.equal(b1.allowed, true);
    assert.equal(b1.hits, 1);
});

test("legitimate user at IP C can recover after IP A exhausts its quota", async () => {
    const now = Date.now();
    const email = `forgot-c-${crypto.randomBytes(8).toString("hex")}@example.test`;
    const rule = (ip) =>
        createRule(
            "forgot:email",
            subjectHash("forgot:email", `${ip}|${email}`),
            2,
            3600
        );

    // IP A exhausts its quota for this email.
    await consume({ ...rule("192.0.2.1"), now });
    await consume({ ...rule("192.0.2.1"), now });
    const blocked = await consume({ ...rule("192.0.2.1"), now });
    assert.equal(blocked.allowed, false);

    // IP C (legitimate user from a different IP) can still request recovery.
    const c1 = await consume({ ...rule("192.0.2.3"), now });
    assert.equal(c1.allowed, true);
});

test("separate IP-wide limits continue to apply independently", async () => {
    const now = Date.now();
    const ipRule = (ip) =>
        createRule(
            "forgot:ip",
            subjectHash("forgot:ip", ip),
            2,
            3600
        );

    // Exhaust IP A's IP-wide limit.
    await consume({ ...ipRule("192.0.2.1"), now });
    await consume({ ...ipRule("192.0.2.1"), now });
    const blockedA = await consume({ ...ipRule("192.0.2.1"), now });
    assert.equal(blockedA.allowed, false);

    // IP B's IP-wide limit is separate and unaffected.
    const allowedB = await consume({ ...ipRule("192.0.2.2"), now });
    assert.equal(allowedB.allowed, true);
});

test("recovery subjects normalize uppercase, mixed-case, and surrounding whitespace", () => {
    const ip = "192.0.2.1";
    const lowercase = "user@example.test";
    const variants = [
        "USER@EXAMPLE.TEST",
        "  UsEr@ExAmPlE.TeSt  "
    ];

    for (const kind of ["forgot", "reset"]) {
        const expected = subjectHash(
            `${kind}:email`,
            `${ip}|${normalizeRecoveryEmail(lowercase)}`
        );

        for (const variant of variants) {
            const actual = subjectHash(
                `${kind}:email`,
                `${ip}|${normalizeRecoveryEmail(variant)}`
            );
            assert.equal(actual, expected);
        }
    }
});

test("reset email and IP buckets are independent", async () => {
    const now = Date.now();
    const email = `reset-${crypto.randomBytes(8).toString("hex")}@example.test`;
    const emailRule = (ip) =>
        createRule(
            "reset:email",
            subjectHash("reset:email", `${ip}|${email}`),
            2,
            3600
        );
    const ipRule = (ip) =>
        createRule(
            "reset:ip",
            subjectHash("reset:ip", ip),
            2,
            3600
        );

    const a1 = await consume({ ...emailRule("192.0.2.1"), now });
    const a2 = await consume({ ...emailRule("192.0.2.1"), now });
    const blockedEmail = await consume({ ...emailRule("192.0.2.1"), now });
    assert.equal(a1.allowed, true);
    assert.equal(a2.allowed, true);
    assert.equal(blockedEmail.allowed, false);

    // IP A's reset:ip quota is a separate bucket and still has capacity.
    const ip1 = await consume({ ...ipRule("192.0.2.1"), now });
    assert.equal(ip1.allowed, true);

    // IP B and IP C retain independent reset-email quotas for the same email.
    const emailB = await consume({ ...emailRule("192.0.2.2"), now });
    assert.equal(emailB.allowed, true);
    const emailC = await consume({ ...emailRule("192.0.2.3"), now });
    assert.equal(emailC.allowed, true);
});
