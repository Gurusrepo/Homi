const crypto = require("crypto");
const path = require("path");

const RETRY_BASE_MS = 30 * 1000;
const RETRY_CAP_MS = 30 * 60 * 1000;
const LEASE_MARGIN_MS = 15 * 1000;

const DEFAULTS = Object.freeze({
    featureEnabled: true,
    otpTtlSeconds: 600,
    otpMaxAttempts: 5,
    otpCooldownSeconds: 60,
    otpMaxPerHour: 3,
    passwordMaxFailures: 5,
    passwordWindowSeconds: 900,
    passwordLockSeconds: 900,
    noticeMaxPerDay: 2,
    outboxPollMs: 2000,
    outboxMaxAttempts: 3,
    outboxLeaseMs: 60000,
    outboxShutdownTimeoutMs: 10000,
    outboxConcurrency: 1,
    smtpConnectionTimeoutMs: 10000,
    smtpGreetingTimeoutMs: 10000,
    smtpSocketTimeoutMs: 20000,
    httpShutdownTimeoutMs: 10000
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

const readSecret = (env, name) => {
    const raw = env[name];
    return typeof raw === "string" ? raw : "";
};

const deriveOutboxKey = (otpSecret) =>
    Buffer.from(
        crypto.hkdfSync(
            "sha256",
            Buffer.from(otpSecret, "utf8"),
            Buffer.from("homi-email-outbox", "utf8"),
            Buffer.from("v1", "utf8"),
            32
        )
    );

const loadEmailConfig = (env = process.env) => {
    const errors = [];
    const { readInt, readBoolean } = createReader(env, errors);

    const featureEnabled = readBoolean(
        "EMAIL_CHANGE_ENABLED",
        DEFAULTS.featureEnabled
    );

    const otpTtlSeconds = readInt("EMAIL_CHANGE_OTP_TTL_SECONDS", {
        min: 60,
        max: 3600,
        defaultValue: DEFAULTS.otpTtlSeconds
    });

    const otpMaxAttempts = readInt("EMAIL_CHANGE_MAX_ATTEMPTS", {
        min: 1,
        max: 10,
        defaultValue: DEFAULTS.otpMaxAttempts
    });

    const otpCooldownSeconds = readInt("EMAIL_CHANGE_COOLDOWN_SECONDS", {
        min: 0,
        max: 3600,
        defaultValue: DEFAULTS.otpCooldownSeconds
    });

    const otpMaxPerHour = readInt("EMAIL_CHANGE_MAX_PER_HOUR", {
        min: 1,
        max: 100,
        defaultValue: DEFAULTS.otpMaxPerHour
    });

    const passwordMaxFailures = readInt(
        "EMAIL_CHANGE_PASSWORD_MAX_FAILURES",
        {
            min: 1,
            max: 20,
            defaultValue: DEFAULTS.passwordMaxFailures
        }
    );

    const passwordWindowSeconds = readInt(
        "EMAIL_CHANGE_PASSWORD_WINDOW_SECONDS",
        {
            min: 60,
            max: 86400,
            defaultValue: DEFAULTS.passwordWindowSeconds
        }
    );

    const passwordLockSeconds = readInt(
        "EMAIL_CHANGE_PASSWORD_LOCK_SECONDS",
        {
            min: 60,
            max: 86400,
            defaultValue: DEFAULTS.passwordLockSeconds
        }
    );

    const noticeMaxPerDay = readInt("EMAIL_NOTICE_MAX_PER_DAY", {
        min: 0,
        max: 10,
        defaultValue: DEFAULTS.noticeMaxPerDay
    });

    const outboxPollMs = readInt("EMAIL_OUTBOX_POLL_MS", {
        min: 250,
        max: 60000,
        defaultValue: DEFAULTS.outboxPollMs
    });

    const outboxMaxAttempts = readInt("EMAIL_OUTBOX_MAX_ATTEMPTS", {
        min: 1,
        max: 5,
        defaultValue: DEFAULTS.outboxMaxAttempts
    });

    const smtpConnectionTimeoutMs = readInt(
        "EMAIL_SMTP_CONNECTION_TIMEOUT_MS",
        {
            min: 1000,
            max: 60000,
            defaultValue: DEFAULTS.smtpConnectionTimeoutMs
        }
    );

    const smtpGreetingTimeoutMs = readInt("EMAIL_SMTP_GREETING_TIMEOUT_MS", {
        min: 1000,
        max: 60000,
        defaultValue: DEFAULTS.smtpGreetingTimeoutMs
    });

    const smtpSocketTimeoutMs = readInt("EMAIL_SMTP_SOCKET_TIMEOUT_MS", {
        min: 1000,
        max: 60000,
        defaultValue: DEFAULTS.smtpSocketTimeoutMs
    });

    const smtpTotalTimeoutMs =
        smtpConnectionTimeoutMs + smtpGreetingTimeoutMs + smtpSocketTimeoutMs;

    const outboxLeaseMs = readInt("EMAIL_OUTBOX_LEASE_MS", {
        min: smtpTotalTimeoutMs + LEASE_MARGIN_MS,
        max: 600000,
        defaultValue: DEFAULTS.outboxLeaseMs
    });

    const outboxShutdownTimeoutMs = readInt(
        "EMAIL_OUTBOX_SHUTDOWN_TIMEOUT_MS",
        {
            min: 1000,
            max: 60000,
            defaultValue: DEFAULTS.outboxShutdownTimeoutMs
        }
    );

    const outboxConcurrency = readInt("EMAIL_OUTBOX_CONCURRENCY", {
        min: 1,
        max: 3,
        defaultValue: DEFAULTS.outboxConcurrency
    });

    const httpShutdownTimeoutMs = readInt("EMAIL_HTTP_SHUTDOWN_TIMEOUT_MS", {
        min: 1000,
        max: 60000,
        defaultValue: DEFAULTS.httpShutdownTimeoutMs
    });

    const otpSecret = readSecret(env, "OTP_SECRET");
    const jwtSecret = readSecret(env, "JWT_SECRET");
    const emailUser = typeof env.EMAIL_USER === "string"
        ? env.EMAIL_USER.trim()
        : "";
    const emailPass = readSecret(env, "EMAIL_PASS");

    if (otpSecret.trim().length < 32) {
        errors.push("OTP_SECRET must be at least 32 characters");
    }

    if (otpSecret && jwtSecret && otpSecret === jwtSecret) {
        errors.push("OTP_SECRET must differ from JWT_SECRET");
    }

    if (featureEnabled) {
        if (!emailUser) {
            errors.push("EMAIL_USER is required when email changes are enabled");
        } else if (emailUser.length > 320 || !emailUser.includes("@")) {
            errors.push("EMAIL_USER must be a valid email address");
        }

        if (!emailPass) {
            errors.push("EMAIL_PASS is required when email changes are enabled");
        } else if (emailPass.length > 512) {
            errors.push("EMAIL_PASS must be at most 512 characters");
        }
    }

    if (outboxLeaseMs < smtpTotalTimeoutMs + LEASE_MARGIN_MS) {
        errors.push(
            "EMAIL_OUTBOX_LEASE_MS must be at least the SMTP timeouts plus " +
            `${LEASE_MARGIN_MS}ms`
        );
    }

    if (outboxShutdownTimeoutMs > outboxLeaseMs) {
        errors.push(
            "EMAIL_OUTBOX_SHUTDOWN_TIMEOUT_MS must not exceed " +
            "EMAIL_OUTBOX_LEASE_MS"
        );
    }

    let retryHorizonMs = 0;

    for (let attempt = 1; attempt < outboxMaxAttempts; attempt += 1) {
        retryHorizonMs += Math.min(
            RETRY_BASE_MS * 2 ** (attempt - 1),
            RETRY_CAP_MS
        );
    }

    if (retryHorizonMs >= otpTtlSeconds * 1000) {
        errors.push(
            "EMAIL_OUTBOX_MAX_ATTEMPTS retry horizon must be shorter than " +
            "EMAIL_CHANGE_OTP_TTL_SECONDS"
        );
    }

    const rawTransport = isAbsent(env.HOMI_EMAIL_TRANSPORT)
        ? "smtp"
        : String(env.HOMI_EMAIL_TRANSPORT).trim().toLowerCase();

    if (!["smtp", "capture", "fail"].includes(rawTransport)) {
        errors.push(
            "HOMI_EMAIL_TRANSPORT must be one of smtp, capture or fail"
        );
    }

    if (
        env.NODE_ENV === "production" &&
        (rawTransport === "capture" || rawTransport === "fail")
    ) {
        errors.push(
            "HOMI_EMAIL_TRANSPORT capture/fail is not allowed in production"
        );
    }

    const captureFile = isAbsent(env.HOMI_EMAIL_CAPTURE_FILE)
        ? null
        : path.resolve(String(env.HOMI_EMAIL_CAPTURE_FILE).trim());

    if (rawTransport === "capture" && !captureFile) {
        errors.push(
            "HOMI_EMAIL_CAPTURE_FILE is required when the capture transport is used"
        );
    }

    if (
        rawTransport === "capture" &&
        captureFile &&
        !isAbsent(env.HOMI_SCENARIO_TEMP_ROOT)
    ) {
        const scenarioRoot = path.resolve(
            String(env.HOMI_SCENARIO_TEMP_ROOT).trim()
        );
        const relative = path.relative(scenarioRoot, captureFile);

        if (
            relative === "" ||
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
        ) {
            errors.push(
                "HOMI_EMAIL_CAPTURE_FILE must be inside the scenario temporary directory"
            );
        }
    }

    if (errors.length > 0) {
        const error = new Error(
            `Invalid email configuration:\n - ${errors.join("\n - ")}`
        );
        error.code = "EMAIL_CONFIG_INVALID";
        error.details = errors.slice();
        throw error;
    }

    return Object.freeze({
        featureEnabled,
        otp: Object.freeze({
            ttlSeconds: otpTtlSeconds,
            maxAttempts: otpMaxAttempts,
            cooldownSeconds: otpCooldownSeconds,
            maxPerHour: otpMaxPerHour,
            passwordMaxFailures,
            passwordWindowSeconds,
            passwordLockSeconds
        }),
        notice: Object.freeze({
            maxPerDay: noticeMaxPerDay
        }),
        outbox: Object.freeze({
            pollMs: outboxPollMs,
            maxAttempts: outboxMaxAttempts,
            leaseMs: outboxLeaseMs,
            shutdownTimeoutMs: outboxShutdownTimeoutMs,
            concurrency: outboxConcurrency
        }),
        smtp: Object.freeze({
            connectionTimeoutMs: smtpConnectionTimeoutMs,
            greetingTimeoutMs: smtpGreetingTimeoutMs,
            socketTimeoutMs: smtpSocketTimeoutMs
        }),
        http: Object.freeze({
            shutdownTimeoutMs: httpShutdownTimeoutMs
        }),
        email: Object.freeze({
            user: emailUser,
            pass: emailPass
        }),
        secrets: Object.freeze({
            otpSecret
        }),
        transport: Object.freeze({
            kind: rawTransport,
            captureFile
        }),
        retry: Object.freeze({
            baseMs: RETRY_BASE_MS,
            capMs: RETRY_CAP_MS
        })
    });
};

let cachedConfig = null;

const getEmailConfig = () => {
    if (!cachedConfig) {
        cachedConfig = loadEmailConfig(process.env);
    }

    return cachedConfig;
};

const resetEmailConfigForTests = () => {
    cachedConfig = null;
};

module.exports = {
    loadEmailConfig,
    getEmailConfig,
    resetEmailConfigForTests,
    deriveOutboxKey,
    DEFAULTS,
    RETRY_BASE_MS,
    RETRY_CAP_MS,
    LEASE_MARGIN_MS
};
