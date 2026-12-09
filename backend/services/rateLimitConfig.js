const net = require("node:net");

const TEST_SECRET =
    "homi-rate-limit-test-secret-0123456789abcdef0123456789abcdef";

const DEFAULTS = Object.freeze({
    enabled: true,
    login: Object.freeze({
        pairMax: 5,
        pairWindowSeconds: 900,
        accountMax: 30,
        accountWindowSeconds: 3600,
        ipMax: 30,
        ipWindowSeconds: 900,
        ipDailyMax: 200,
        ipDailyWindowSeconds: 86400
    }),
    register: Object.freeze({
        ipMax: 5,
        ipWindowSeconds: 3600,
        ipDailyMax: 20,
        ipDailyWindowSeconds: 86400,
        emailMax: 3,
        emailWindowSeconds: 3600
    }),
    forgot: Object.freeze({
        emailCooldownMax: 1,
        emailCooldownWindowSeconds: 60,
        emailMax: 3,
        emailWindowSeconds: 3600,
        emailDailyMax: 10,
        emailDailyWindowSeconds: 86400,
        // Five recovery requests are allowed per fixed 24-hour window;
        // expiry prevents an indefinite account lockout.
        accountIssuanceDailyMax: 5,
        accountIssuanceDailyWindowSeconds: 86400,
        ipMax: 10,
        ipWindowSeconds: 3600,
        ipDailyMax: 30,
        ipDailyWindowSeconds: 86400
    }),
    reset: Object.freeze({
        emailMax: 10,
        emailWindowSeconds: 3600,
        emailDailyMax: 30,
        emailDailyWindowSeconds: 86400,
        // Failed-verification counters also expire at the fixed 24-hour
        // boundary and are cleared early only after a successful reset.
        accountFailureDailyMax: 15,
        accountFailureDailyWindowSeconds: 86400,
        ipMax: 30,
        ipWindowSeconds: 3600
    }),
    emailChange: Object.freeze({
        ipMax: 10,
        ipWindowSeconds: 3600,
        userDailyMax: 10,
        userDailyWindowSeconds: 86400,
        targetDailyMax: 10,
        targetDailyWindowSeconds: 86400,
        verifyUserMax: 15,
        verifyUserWindowSeconds: 3600,
        verifyIpMax: 30,
        verifyIpWindowSeconds: 3600
    }),
    retentionSeconds: 172800,
    cleanupIntervalSeconds: 600
});

const isAbsent = (value) =>
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "");

const createReader = (env, errors) => {
    const readInt = (name, { min, max, defaultValue }) => {
        const raw = env[name];

        if (isAbsent(raw)) {
            return defaultValue;
        }

        const text = String(raw).trim();

        if (!/^\d+$/.test(text)) {
            errors.push(`${name} must be an integer between ${min} and ${max}`);
            return defaultValue;
        }

        const value = Number(text);

        if (!Number.isSafeInteger(value) || value < min || value > max) {
            errors.push(`${name} must be an integer between ${min} and ${max}`);
            return defaultValue;
        }

        return value;
    };

    const readBoolean = (name, defaultValue) => {
        const raw = env[name];

        if (isAbsent(raw)) {
            return defaultValue;
        }

        const text = String(raw).trim().toLowerCase();

        if (text === "true" || text === "1") {
            return true;
        }

        if (text === "false" || text === "0") {
            return false;
        }

        errors.push(`${name} must be one of true, false, 1 or 0`);
        return defaultValue;
    };

    return { readInt, readBoolean };
};

const readSecret = (env, name) =>
    typeof env[name] === "string" ? env[name] : "";

const isValidProxyEntry = (entry) => {
    const slash = entry.indexOf("/");

    if (slash === -1) {
        return net.isIP(entry) !== 0;
    }

    const address = entry.slice(0, slash);
    const prefix = entry.slice(slash + 1);
    const family = net.isIP(address);

    if (!family || !/^\d+$/.test(prefix)) {
        return false;
    }

    const bits = Number(prefix);

    return (
        Number.isSafeInteger(bits) &&
        bits >= 0 &&
        bits <= (family === 6 ? 128 : 32)
    );
};

// Express accepts false, a hop count, or a list of trusted proxy IPs/CIDRs.
// `true` is rejected because it lets any direct client spoof the forwarding
// header and choose its own rate-limit identity.
const parseTrustProxy = (raw) => {
    if (raw === undefined || raw === null) {
        return false;
    }

    const text = String(raw).trim();

    if (!text || text === "0" || text.toLowerCase() === "false") {
        return false;
    }

    if (text.toLowerCase() === "true") {
        throw new Error(
            "TRUST_PROXY=true is not allowed; configure a hop count or " +
            "trusted proxy IPs/CIDRs instead"
        );
    }

    if (/^\d+$/.test(text)) {
        const hops = Number(text);

        if (!Number.isSafeInteger(hops) || hops < 1 || hops > 10) {
            throw new Error(
                "TRUST_PROXY hop count must be an integer between 1 and 10"
            );
        }

        return hops;
    }

    const entries = text
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);

    if (entries.length === 0) {
        throw new Error(
            "TRUST_PROXY must be false, a hop count, or a comma-separated " +
            "list of trusted proxy IPs/CIDRs"
        );
    }

    for (const entry of entries) {
        if (!isValidProxyEntry(entry)) {
            throw new Error(
                `TRUST_PROXY entry is not a valid IP or CIDR: ${entry}`
            );
        }
    }

    return entries;
};

const hasShortRepeatingPattern = (secret) => {
    for (let period = 1; period <= Math.floor(secret.length / 2); period += 1) {
        let repeats = true;

        for (let index = period; index < secret.length; index += 1) {
            if (secret[index] !== secret[index % period]) {
                repeats = false;
                break;
            }
        }

        if (repeats) {
            return true;
        }
    }

    return false;
};

const isGeneratedSecretFormat = (secret) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) {
        return false;
    }

    const bytes = Buffer.from(secret, "base64url");

    return (
        bytes.length === 32 &&
        bytes.toString("base64url") === secret &&
        !hasShortRepeatingPattern(secret)
    );
};

// Size and pattern checks cannot prove entropy. Generate production secrets
// with crypto.randomBytes(32).toString("base64url").

const buildRateLimitConfig = (env, allowTestFallback) => {
    const errors = [];
    const { readInt, readBoolean } = createReader(env, errors);

    const enabled = readBoolean("RATE_LIMIT_ENABLED", DEFAULTS.enabled);

    const loginPairMax = readInt("RATE_LIMIT_LOGIN_PAIR_MAX", {
        min: 1,
        max: 1000,
        defaultValue: DEFAULTS.login.pairMax
    });
    const loginAccountMax = readInt("RATE_LIMIT_LOGIN_ACCOUNT_MAX", {
        min: 1,
        max: 10000,
        defaultValue: DEFAULTS.login.accountMax
    });
    const loginIpMax = readInt("RATE_LIMIT_LOGIN_IP_MAX", {
        min: 1,
        max: 10000,
        defaultValue: DEFAULTS.login.ipMax
    });
    const loginIpDailyMax = readInt("RATE_LIMIT_LOGIN_IP_DAILY_MAX", {
        min: 1,
        max: 100000,
        defaultValue: DEFAULTS.login.ipDailyMax
    });

    const registerIpMax = readInt("RATE_LIMIT_REGISTER_IP_MAX", {
        min: 1,
        max: 1000,
        defaultValue: DEFAULTS.register.ipMax
    });
    const registerIpDailyMax = readInt("RATE_LIMIT_REGISTER_IP_DAILY_MAX", {
        min: 1,
        max: 10000,
        defaultValue: DEFAULTS.register.ipDailyMax
    });
    const registerEmailMax = readInt("RATE_LIMIT_REGISTER_EMAIL_MAX", {
        min: 1,
        max: 1000,
        defaultValue: DEFAULTS.register.emailMax
    });

    const forgotEmailCooldownMax = readInt(
        "RATE_LIMIT_FORGOT_EMAIL_COOLDOWN_MAX",
        {
            min: 1,
            max: 100,
            defaultValue: DEFAULTS.forgot.emailCooldownMax
        }
    );
    const forgotEmailMax = readInt("RATE_LIMIT_FORGOT_EMAIL_MAX", {
        min: 1,
        max: 1000,
        defaultValue: DEFAULTS.forgot.emailMax
    });
    const forgotEmailDailyMax = readInt(
        "RATE_LIMIT_FORGOT_EMAIL_DAILY_MAX",
        {
            min: 1,
            max: 10000,
            defaultValue: DEFAULTS.forgot.emailDailyMax
        }
    );
    const forgotAccountIssuanceDailyMax = readInt(
        "RATE_LIMIT_FORGOT_ACCOUNT_ISSUANCE_DAILY_MAX",
        {
            min: 1,
            max: 1000,
            defaultValue: DEFAULTS.forgot.accountIssuanceDailyMax
        }
    );
    const forgotIpMax = readInt("RATE_LIMIT_FORGOT_IP_MAX", {
        min: 1,
        max: 10000,
        defaultValue: DEFAULTS.forgot.ipMax
    });
    const forgotIpDailyMax = readInt("RATE_LIMIT_FORGOT_IP_DAILY_MAX", {
        min: 1,
        max: 100000,
        defaultValue: DEFAULTS.forgot.ipDailyMax
    });

    const resetEmailMax = readInt("RATE_LIMIT_RESET_EMAIL_MAX", {
        min: 1,
        max: 1000,
        defaultValue: DEFAULTS.reset.emailMax
    });
    const resetEmailDailyMax = readInt(
        "RATE_LIMIT_RESET_EMAIL_DAILY_MAX",
        {
            min: 1,
            max: 10000,
            defaultValue: DEFAULTS.reset.emailDailyMax
        }
    );
    const resetAccountFailureDailyMax = readInt(
        "RATE_LIMIT_RESET_ACCOUNT_FAILURE_DAILY_MAX",
        {
            min: 1,
            max: 1000,
            defaultValue: DEFAULTS.reset.accountFailureDailyMax
        }
    );
    const resetIpMax = readInt("RATE_LIMIT_RESET_IP_MAX", {
        min: 1,
        max: 10000,
        defaultValue: DEFAULTS.reset.ipMax
    });

    const emailChangeIpMax = readInt("RATE_LIMIT_EMAIL_CHANGE_IP_MAX", {
        min: 1,
        max: 10000,
        defaultValue: DEFAULTS.emailChange.ipMax
    });
    const emailChangeUserDailyMax = readInt(
        "RATE_LIMIT_EMAIL_CHANGE_USER_DAILY_MAX",
        {
            min: 1,
            max: 10000,
            defaultValue: DEFAULTS.emailChange.userDailyMax
        }
    );
    const emailChangeTargetDailyMax = readInt(
        "RATE_LIMIT_EMAIL_CHANGE_TARGET_DAILY_MAX",
        {
            min: 1,
            max: 10000,
            defaultValue: DEFAULTS.emailChange.targetDailyMax
        }
    );
    const emailChangeVerifyUserMax = readInt(
        "RATE_LIMIT_EMAIL_CHANGE_VERIFY_USER_MAX",
        {
            min: 1,
            max: 10000,
            defaultValue: DEFAULTS.emailChange.verifyUserMax
        }
    );
    const emailChangeVerifyIpMax = readInt(
        "RATE_LIMIT_EMAIL_CHANGE_VERIFY_IP_MAX",
        {
            min: 1,
            max: 10000,
            defaultValue: DEFAULTS.emailChange.verifyIpMax
        }
    );

    const retentionSeconds = readInt("RATE_LIMIT_RETENTION_SECONDS", {
        min: 3600,
        max: 2592000,
        defaultValue: DEFAULTS.retentionSeconds
    });
    const cleanupIntervalSeconds = readInt(
        "RATE_LIMIT_CLEANUP_INTERVAL_SECONDS",
        {
            min: 60,
            max: 86400,
            defaultValue: DEFAULTS.cleanupIntervalSeconds
        }
    );

    const configuredSecret = readSecret(env, "RATE_LIMIT_SECRET");
    const isTestEnv = env.NODE_ENV === "test";
    const isExplicitTestMode =
        allowTestFallback &&
        isTestEnv &&
        env.HOMI_RATE_LIMIT_TEST_MODE === "1";
    if (env.HOMI_RATE_LIMIT_TEST_MODE === "1" && !isTestEnv) {
        errors.push(
            "HOMI_RATE_LIMIT_TEST_MODE=1 is only permitted when NODE_ENV=test"
        );
    }
    const secret =
        configuredSecret ||
        (isExplicitTestMode ? TEST_SECRET : "");

    if (env.NODE_ENV === "production" && !configuredSecret) {
        errors.push(
            "RATE_LIMIT_SECRET must be explicitly configured in production"
        );
    }

    if (secret.length < 32) {
        errors.push("RATE_LIMIT_SECRET must be at least 32 characters");
    } else if (
        configuredSecret &&
        !isGeneratedSecretFormat(configuredSecret)
    ) {
        errors.push(
            "RATE_LIMIT_SECRET must be a canonical 43-character base64url " +
            "value encoding 32 bytes and not a short repeating pattern"
        );
    }

    if (configuredSecret === TEST_SECRET) {
        errors.push(
            "RATE_LIMIT_SECRET must not use the built-in test secret"
        );
    }

    if (
        configuredSecret &&
        ((env.JWT_SECRET && configuredSecret === env.JWT_SECRET) ||
            (env.OTP_SECRET && configuredSecret === env.OTP_SECRET))
    ) {
        errors.push(
            "RATE_LIMIT_SECRET must differ from JWT_SECRET and OTP_SECRET"
        );
    }

    if (errors.length > 0) {
        const error = new Error(
            `Invalid rate-limit configuration:\n - ${errors.join("\n - ")}`
        );
        error.code = "RATE_LIMIT_CONFIG_INVALID";
        error.details = errors.slice();
        throw error;
    }

    return Object.freeze({
        enabled,
        secret,
        login: Object.freeze({
            pairMax: loginPairMax,
            pairWindowSeconds: DEFAULTS.login.pairWindowSeconds,
            accountMax: loginAccountMax,
            accountWindowSeconds: DEFAULTS.login.accountWindowSeconds,
            ipMax: loginIpMax,
            ipWindowSeconds: DEFAULTS.login.ipWindowSeconds,
            ipDailyMax: loginIpDailyMax,
            ipDailyWindowSeconds: DEFAULTS.login.ipDailyWindowSeconds
        }),
        register: Object.freeze({
            ipMax: registerIpMax,
            ipWindowSeconds: DEFAULTS.register.ipWindowSeconds,
            ipDailyMax: registerIpDailyMax,
            ipDailyWindowSeconds: DEFAULTS.register.ipDailyWindowSeconds,
            emailMax: registerEmailMax,
            emailWindowSeconds: DEFAULTS.register.emailWindowSeconds
        }),
        forgot: Object.freeze({
            emailCooldownMax: forgotEmailCooldownMax,
            emailCooldownWindowSeconds:
                DEFAULTS.forgot.emailCooldownWindowSeconds,
            emailMax: forgotEmailMax,
            emailWindowSeconds: DEFAULTS.forgot.emailWindowSeconds,
            emailDailyMax: forgotEmailDailyMax,
            emailDailyWindowSeconds: DEFAULTS.forgot.emailDailyWindowSeconds,
            accountIssuanceDailyMax: forgotAccountIssuanceDailyMax,
            accountIssuanceDailyWindowSeconds:
                DEFAULTS.forgot.accountIssuanceDailyWindowSeconds,
            ipMax: forgotIpMax,
            ipWindowSeconds: DEFAULTS.forgot.ipWindowSeconds,
            ipDailyMax: forgotIpDailyMax,
            ipDailyWindowSeconds: DEFAULTS.forgot.ipDailyWindowSeconds
        }),
        reset: Object.freeze({
            emailMax: resetEmailMax,
            emailWindowSeconds: DEFAULTS.reset.emailWindowSeconds,
            emailDailyMax: resetEmailDailyMax,
            emailDailyWindowSeconds: DEFAULTS.reset.emailDailyWindowSeconds,
            accountFailureDailyMax: resetAccountFailureDailyMax,
            accountFailureDailyWindowSeconds:
                DEFAULTS.reset.accountFailureDailyWindowSeconds,
            ipMax: resetIpMax,
            ipWindowSeconds: DEFAULTS.reset.ipWindowSeconds
        }),
        emailChange: Object.freeze({
            ipMax: emailChangeIpMax,
            ipWindowSeconds: DEFAULTS.emailChange.ipWindowSeconds,
            userDailyMax: emailChangeUserDailyMax,
            userDailyWindowSeconds:
                DEFAULTS.emailChange.userDailyWindowSeconds,
            targetDailyMax: emailChangeTargetDailyMax,
            targetDailyWindowSeconds:
                DEFAULTS.emailChange.targetDailyWindowSeconds,
            verifyUserMax: emailChangeVerifyUserMax,
            verifyUserWindowSeconds:
                DEFAULTS.emailChange.verifyUserWindowSeconds,
            verifyIpMax: emailChangeVerifyIpMax,
            verifyIpWindowSeconds:
                DEFAULTS.emailChange.verifyIpWindowSeconds
        }),
        retentionSeconds,
        cleanupIntervalSeconds
    });
};

const loadRateLimitConfig = (env = process.env) =>
    buildRateLimitConfig(env, false);

const loadTestRateLimitConfig = (env = process.env) => {
    if (
        env.NODE_ENV !== "test" ||
        env.HOMI_RATE_LIMIT_TEST_MODE !== "1"
    ) {
        throw new Error(
            "Test rate-limit configuration requires NODE_ENV=test and " +
            "HOMI_RATE_LIMIT_TEST_MODE=1"
        );
    }

    return buildRateLimitConfig(env, true);
};

let cachedConfig = null;

const getRateLimitConfig = () => {
    if (!cachedConfig) {
        cachedConfig = loadRateLimitConfig(process.env);
    }

    return cachedConfig;
};

const resetRateLimitConfigForTests = () => {
    cachedConfig = null;
};

module.exports = {
    DEFAULTS,
    TEST_SECRET,
    loadRateLimitConfig,
    loadTestRateLimitConfig,
    getRateLimitConfig,
    resetRateLimitConfigForTests,
    parseTrustProxy
};
