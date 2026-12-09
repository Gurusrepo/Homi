const crypto = require("crypto");
const fs = require("fs");
const nodemailer = require("nodemailer");
const { getEmailConfig, deriveOutboxKey } = require("./emailConfig");

const IV_LENGTH_BYTES = 12;

const getKey = () => {
    const config = getEmailConfig();
    return deriveOutboxKey(config.secrets.otpSecret);
};

const encryptBody = (plaintext) => {
    const iv = crypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
    const ciphertext = Buffer.concat([
        cipher.update(Buffer.from(plaintext, "utf8")),
        cipher.final()
    ]);

    return {
        ciphertext,
        iv,
        authTag: cipher.getAuthTag()
    };
};

const decryptBody = ({ ciphertext, iv, authTag }) => {
    const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
    decipher.setAuthTag(authTag);

    return Buffer.concat([
        decipher.update(ciphertext),
        decipher.final()
    ]).toString("utf8");
};

const assertCryptoReady = () => {
    const probe = `homi-outbox-self-test-${crypto.randomBytes(8).toString("hex")}`;
    const encrypted = encryptBody(probe);
    const decrypted = decryptBody(encrypted);

    if (decrypted !== probe) {
        throw new Error("Email outbox encryption self-test failed");
    }

    return true;
};

const createCaptureTransport = (config) => ({
    sendMail: async (message) => {
        fs.appendFileSync(
            config.transport.captureFile,
            `${JSON.stringify({
                to: message.to,
                subject: message.subject,
                text: message.text,
                sentAt: Date.now()
            })}\n`,
            { mode: 0o600 }
        );

        return { messageId: `capture-${crypto.randomUUID()}` };
    }
});

const createFailTransport = () => ({
    sendMail: async () => {
        const error = new Error("SMTP delivery disabled by configuration");
        error.code = "SMTP_DISABLED";
        throw error;
    }
});

const createSmtpTransport = (config) =>
    nodemailer.createTransport({
        service: "gmail",
        auth: {
            user: config.email.user,
            pass: config.email.pass
        },
        connectionTimeout: config.smtp.connectionTimeoutMs,
        greetingTimeout: config.smtp.greetingTimeoutMs,
        socketTimeout: config.smtp.socketTimeoutMs
    });

let cachedTransport = null;
let cachedTransportSignature = null;

const getTransport = () => {
    const config = getEmailConfig();
    const signature = [
        config.transport.kind,
        config.transport.captureFile,
        config.email.user
    ].join("|");

    if (cachedTransport && cachedTransportSignature === signature) {
        return cachedTransport;
    }

    if (config.transport.kind === "capture") {
        cachedTransport = createCaptureTransport(config);
    } else if (config.transport.kind === "fail") {
        cachedTransport = createFailTransport();
    } else {
        cachedTransport = createSmtpTransport(config);
    }

    cachedTransportSignature = signature;

    return cachedTransport;
};

const resetTransportForTests = () => {
    cachedTransport = null;
    cachedTransportSignature = null;
};

const formatFrom = (config) => `"Homi" <${config.email.user}>`;

const buildOtpEmail = ({ code, ttlSeconds }) => {
    const minutes = Math.max(1, Math.round(ttlSeconds / 60));

    return {
        subject: "Homi - Verify your new email address",
        text:
            `Your Homi email verification code is ${code}. ` +
            `It expires in ${minutes} minutes. ` +
            "Do not share this code with anyone."
    };
};

const buildRegistrationOtpEmail = ({ code }) => ({
    subject: "Homi - Verify your email address",
    text:
        `Your Homi account verification code is ${code}. ` +
        "It expires in 10 minutes. Do not share this code with anyone."
});

const buildBlockedNoticeEmail = () => ({
    subject: "Homi - Email address request",
    text:
        "Someone tried to use this email address for a Homi account. " +
        "If this was you, no action is needed. " +
        "If it was not you, you can safely ignore this message. " +
        "Homi will never ask you for a code sent to another address."
});

const buildCompletedNoticeEmail = () => ({
    subject: "Homi - Your email address was changed",
    text:
        "The email address on your Homi account was changed. " +
        "If you made this change, no action is needed. " +
        "If you did not, reset your password immediately and contact support."
});

module.exports = {
    encryptBody,
    decryptBody,
    assertCryptoReady,
    getTransport,
    resetTransportForTests,
    formatFrom,
    buildOtpEmail,
    buildRegistrationOtpEmail,
    buildBlockedNoticeEmail,
    buildCompletedNoticeEmail
};
