const initializedb = require("../database/database");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const crypto = require("crypto");  // built-in module
const nodemailer = require("nodemailer"); // mail otp verification

const emailService = require("../services/emailService");
const { getEmailConfig } = require("../services/emailConfig");
const emailChangeService = require("../services/emailChangeService");
const { getRateLimitConfig } = require("../services/rateLimitConfig");
const {
  subjectHash,
  consume,
  consumeWithDb,
  peek,
  peekWithDb,
  reset,
  resetWithDb,
  createRule
} = require("../services/rateLimitService");
const {
  applyRateLimit,
  runLimiter,
  clientIp,
  sendRateLimited
} = require("../middleware/rateLimit");

// Email validation
const isValidEmail = (email) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const normalizeRecoveryEmail = (email) => email.trim().toLowerCase();
const REGISTRATION_OTP_TTL_MS = 10 * 60 * 1000;
const REGISTRATION_OTP_MAX_ATTEMPTS = 5;

const registrationIpRules = (config, ip) => [
  createRule(
    "register:ip",
    subjectHash("register:ip", ip),
    config.register.ipMax,
    config.register.ipWindowSeconds
  ),
  createRule(
    "register:ip:day",
    subjectHash("register:ip:day", ip),
    config.register.ipDailyMax,
    config.register.ipDailyWindowSeconds
  )
];

const registrationEmailRule = (config, email) =>
  createRule(
    "register:email",
    subjectHash("register:email", email),
    config.register.emailMax,
    config.register.emailWindowSeconds
  );

const hashRegistrationOtp = (secret, userId, otp) =>
  crypto
    .createHmac("sha256", secret)
    .update(`registration:${userId}:${otp}`)
    .digest("hex");

const signAuthToken = (user, secret) =>
  jwt.sign(
    {
      user_id: user.user_id,
      token_version: user.token_version
    },
    secret,
    { expiresIn: "1h" }
  );

const sendRegistrationOtp = async (email, otp, emailConfig) => {
  const message = emailService.buildRegistrationOtpEmail({ code: otp });
  const transport = emailService.getTransport();

  await transport.sendMail({
    from: emailService.formatFrom(emailConfig),
    to: email,
    subject: message.subject,
    text: message.text
  });
};

// A fixed-cost comparison for unknown usernames keeps login timing close to
// a real account lookup and prevents username enumeration by timing.
let dummyPasswordHash = null;
const getDummyPasswordHash = () => {
  if (!dummyPasswordHash) {
    dummyPasswordHash = bcrypt.hashSync(
      crypto.randomBytes(32).toString("hex"),
      10
    );
  }

  return dummyPasswordHash;
};

// register user

const createUser = async (request, response) => {
  try {
    const config = getRateLimitConfig();
    const ip = clientIp(request);

    const ipRules = registrationIpRules(config, ip);

    if (!(await applyRateLimit(response, ipRules))) {
      return;
    }

    const { name, user_name, email, password, phone } = request.body || {};
    
    // Validate required fields
    if (
      typeof name !== "string" ||
      typeof user_name !== "string" ||
      typeof email !== "string" ||
      typeof phone !== "string" ||
      typeof password !== "string" ||
      !name.trim() ||
      !user_name.trim() ||
      !email.trim() ||
      !phone.trim()
    ) {
      return response.status(400).send("Provide proper and necessary informations");
    }


    const normalizedEmail = email.trim().toLowerCase();

    if (!isValidEmail(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
    }
    if (! /^\d{10}$/.test(phone)){
      return response.status(400).send("Invalid Mobile Number")
    }

    if (/\s/.test(password)) {
      return response.status(400).send("Password must not contain spaces");
    }

    if ((password).length < 8) {
      return response.status(400).send("Password must be minimum 8 characters");
    }

    const emailRules = [registrationEmailRule(config, normalizedEmail)];

    if (!(await applyRateLimit(response, emailRules))) {
      return;
    }

    const emailConfig = getEmailConfig();
    const hashedPassword = await bcrypt.hash(password, 10);
    const issuance = await initializedb.withTransaction(
      async (transactionDb) => {
        const inserted = await transactionDb.run(
          `INSERT INTO users
              (name, user_name, email, password, phone, email_verified)
           VALUES (?, ?, ?, ?, ?, 0)`,
          [
            name.trim(),
            user_name.trim(),
            normalizedEmail,
            hashedPassword,
            phone.trim()
          ]
        );
        const otp = crypto.randomInt(100000, 1000000).toString();
        const now = Date.now();

        await transactionDb.run(
          `INSERT INTO registration_email_verifications
              (user_id, otp_hash, attempts, created_at, expires_at)
           VALUES (?, ?, 0, ?, ?)`,
          [
            inserted.lastID,
            hashRegistrationOtp(
              emailConfig.secrets.otpSecret,
              inserted.lastID,
              otp
            ),
            now,
            now + REGISTRATION_OTP_TTL_MS
          ]
        );

        return { otp };
      }
    );

    try {
      await sendRegistrationOtp(normalizedEmail, issuance.otp, emailConfig);
    } catch (emailError) {
      console.error("Registration email delivery failed:", emailError.message);
      return response
        .status(503)
        .send("Unable to send verification email. Please try again.");
    }

    return response
      .status(201)
      .send("User created Successfully. Verify the OTP sent to your email.");
  } catch (err) {

    if (
      err.message.includes("SQLITE_CONSTRAINT: UNIQUE constraint failed: users.user_name")
    ) {
      return response.status(409).send("User Name Already Exits");
    }

     else if (
      err.message.includes("SQLITE_CONSTRAINT: UNIQUE constraint failed: users.email") ||
      err.message.includes("ux_users_email_lower")
    ) {
      return response.status(409).send("Email Already Exits");
    }
     
    console.error("SIGN UP error:", err.message);
    return response.status(500).send("Unable to SIGN UP user");

  }
};

const resendRegistrationVerification = async (request, response) => {
  try {
    const { email } = request.body || {};

    if (typeof email !== "string" || !email.trim()) {
      return response.status(400).send("Given email is not valid");
    }

    const normalizedEmail = normalizeRecoveryEmail(email);

    if (!isValidEmail(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
    }

    const rateConfig = getRateLimitConfig();
    const ip = clientIp(request);
    const rules = [
      ...registrationIpRules(rateConfig, ip),
      registrationEmailRule(rateConfig, normalizedEmail)
    ];

    if (!(await applyRateLimit(response, rules))) {
      return;
    }

    const emailConfig = getEmailConfig();
    const issuance = await initializedb.withTransaction(
      async (transactionDb) => {
        const user = await transactionDb.get(
          `SELECT u.user_id, v.otp_hash
             FROM users u
             LEFT JOIN registration_email_verifications v
                    ON v.user_id = u.user_id
            WHERE lower(u.email) = ?
              AND u.is_active = 1
              AND u.email_verified = 0`,
          [normalizedEmail]
        );

        if (!user) {
          return null;
        }

        let otp;
        let otpHash;
        do {
          otp = crypto.randomInt(100000, 1000000).toString();
          otpHash = hashRegistrationOtp(
            emailConfig.secrets.otpSecret,
            user.user_id,
            otp
          );
        } while (otpHash === user.otp_hash);
        const now = Date.now();

        await transactionDb.run(
          `INSERT INTO registration_email_verifications
              (user_id, otp_hash, attempts, created_at, expires_at)
           VALUES (?, ?, 0, ?, ?)
           ON CONFLICT(user_id)
           DO UPDATE SET
               otp_hash = excluded.otp_hash,
               attempts = 0,
               created_at = excluded.created_at,
               expires_at = excluded.expires_at`,
          [
            user.user_id,
            otpHash,
            now,
            now + REGISTRATION_OTP_TTL_MS
          ]
        );

        return { otp };
      }
    );

    if (!issuance) {
      return response
        .status(200)
        .send("If the account is pending verification, an OTP will be sent.");
    }

    try {
      await sendRegistrationOtp(
        normalizedEmail,
        issuance.otp,
        emailConfig
      );
    } catch (emailError) {
      console.error("Registration email delivery failed:", emailError.message);
      return response
        .status(503)
        .send("Unable to send verification email. Please try again.");
    }

    return response
      .status(200)
      .send("If the account is pending verification, an OTP will be sent.");
  } catch (err) {
    console.error("Resend registration verification error:", err.message);
    return response.status(500).send("Unable to resend verification email");
  }
};

const verifyRegistrationEmail = async (request, response) => {
  try {
    const { email, otp } = request.body || {};

    if (
      typeof email !== "string" ||
      typeof otp !== "string" ||
      !email.trim() ||
      !/^\d{6}$/.test(otp)
    ) {
      return response.status(400).send("Invalid or expired OTP");
    }

    const normalizedEmail = normalizeRecoveryEmail(email);

    if (!isValidEmail(normalizedEmail)) {
      return response.status(400).send("Invalid or expired OTP");
    }

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      console.error("JWT_SECRET is not configured");
      return response.status(500).send("Server configuration error");
    }

    const emailConfig = getEmailConfig();
    const result = await initializedb.withTransaction(
      async (transactionDb, { commit, rollback }) => {
        const verification = await transactionDb.get(
          `SELECT u.user_id,
                  u.is_active,
                  u.email_verified,
                  u.token_version,
                  v.otp_hash,
                  v.attempts,
                  v.expires_at
             FROM users u
             INNER JOIN registration_email_verifications v
                     ON v.user_id = u.user_id
            WHERE lower(u.email) = ?`,
          [normalizedEmail]
        );

        if (
          !verification ||
          Number(verification.is_active) !== 1 ||
          Number(verification.email_verified) !== 0
        ) {
          await rollback();
          return null;
        }

        if (Date.now() >= verification.expires_at) {
          await transactionDb.run(
            `DELETE FROM registration_email_verifications
              WHERE user_id = ?`,
            [verification.user_id]
          );
          await commit();
          return null;
        }

        if (verification.attempts >= REGISTRATION_OTP_MAX_ATTEMPTS) {
          await rollback();
          return null;
        }

        const submittedHash = Buffer.from(
          hashRegistrationOtp(
            emailConfig.secrets.otpSecret,
            verification.user_id,
            otp
          ),
          "hex"
        );
        const storedHash = Buffer.from(verification.otp_hash, "hex");
        const matches =
          storedHash.length === submittedHash.length &&
          crypto.timingSafeEqual(storedHash, submittedHash);

        if (!matches) {
          await transactionDb.run(
            `UPDATE registration_email_verifications
                SET attempts = attempts + 1
              WHERE user_id = ?`,
            [verification.user_id]
          );
          await commit();
          return null;
        }

        const token = signAuthToken(verification, jwtSecret);
        const verified = await transactionDb.run(
          `UPDATE users
              SET email_verified = 1
            WHERE user_id = ?
              AND email_verified = 0
              AND is_active = 1`,
          [verification.user_id]
        );
        const consumed = await transactionDb.run(
          `DELETE FROM registration_email_verifications
            WHERE user_id = ?`,
          [verification.user_id]
        );

        if (verified.changes !== 1 || consumed.changes !== 1) {
          await rollback();
          return null;
        }

        await commit();
        return { token };
      }
    );

    if (!result) {
      return response.status(400).send("Invalid or expired OTP");
    }

    return response.status(200).json({ token: result.token });
  } catch (err) {
    console.error("Registration email verification error:", err.message);
    return response.status(500).send("Unable to verify email");
  }
};



// login user

const loginUser = async (request, response) => {
  try {
    const db = await initializedb();
    const { user_name, password } = request.body || {};
    
    if( typeof user_name !== "string" ||
        typeof password !== "string" ||
        !user_name.trim() || 
        !password.trim() 
      ){
         return response.status(400).send("Valid Username and password are required")
    }

    const config = getRateLimitConfig();
    const ip = clientIp(request);
    const username = user_name.trim();
    const pairSubject = subjectHash("login:pair", `${username}|${ip}`);
    const accountSubject = subjectHash("login:account", username);

    // Every attempt counts against the IP buckets. This bounds CPU use and
    // single-host spraying before bcrypt runs.
    const ipRules = [
      createRule(
        "login:ip",
        subjectHash("login:ip", ip),
        config.login.ipMax,
        config.login.ipWindowSeconds
      ),
      createRule(
        "login:ip:day",
        subjectHash("login:ip:day", ip),
        config.login.ipDailyMax,
        config.login.ipDailyWindowSeconds
      )
    ];

    if (!(await applyRateLimit(response, ipRules))) {
      return;
    }

    // Cheap pre-check so an already-locked pair or account never reaches
    // bcrypt. The authoritative failure increment still happens below.
    const locks = await runLimiter(response, async () => ({
      pair: await peek({
        bucket: "login:pair",
        subject: pairSubject,
        limit: config.login.pairMax,
        windowMs: config.login.pairWindowSeconds * 1000
      }),
      account: await peek({
        bucket: "login:account",
        subject: accountSubject,
        limit: config.login.accountMax,
        windowMs: config.login.accountWindowSeconds * 1000
      })
    }));

    if (!locks) {
      return;
    }

    if (!locks.pair.allowed || !locks.account.allowed) {
      return sendRateLimited(
        response,
        Math.max(
          locks.pair.retryAfterSeconds,
          locks.account.retryAfterSeconds
        )
      );
    }

    const getUserQuery = `SELECT user_id, password, is_active, email_verified, token_version
                            FROM users
                            WHERE user_name = ?`;

    const getUser = await db.get(getUserQuery, [username]);

    // Compare the password even for missing or inactive accounts so the
    // response does not reveal whether the account exists.
    const passwordMatches = getUser
      ? await bcrypt.compare(password, getUser.password)
      : await bcrypt.compare(password, getDummyPasswordHash());

    if (!getUser ||
        Number(getUser.is_active) !== 1 ||
        Number(getUser.email_verified) !== 1 ||
        !passwordMatches
      ) {
        const failure = await runLimiter(response, async () => ({
          pair: await consume({
            bucket: "login:pair",
            subject: pairSubject,
            limit: config.login.pairMax,
            windowMs: config.login.pairWindowSeconds * 1000
          }),
          account: await consume({
            bucket: "login:account",
            subject: accountSubject,
            limit: config.login.accountMax,
            windowMs: config.login.accountWindowSeconds * 1000
          })
        }));

        if (!failure) {
          return;
        }

        if (!failure.pair.allowed || !failure.account.allowed) {
          return sendRateLimited(
            response,
            Math.max(
              failure.pair.retryAfterSeconds,
              failure.account.retryAfterSeconds
            )
          );
        }

        return response.status(401).send("Invalid username or password");
    }

    const cleared = await runLimiter(response, async () => {
      await reset({ bucket: "login:pair", subject: pairSubject });
      await reset({ bucket: "login:account", subject: accountSubject });
      return true;
    });

    if (!cleared) {
      return;
    }

    const secret = process.env.JWT_SECRET;

    if (!secret){
        console.error("JWT_SECRET is not configured");
        return response.status(500).send("Server configuration error");
    }

    const token = signAuthToken(getUser, secret);
    response.status(200).send({ token });
  } catch (err) {
    console.error("login error :" , err.message);
    response.status(500).send("Unable to log in");
  }
};




// Forgot Password - Send OTP

const forgotPassword = async (request, response) => {
  try {
    const db = await initializedb();
    const { email } = request.body || {};

    if (typeof email !== "string" || !email.trim()) {
      return response.status(400).send("Given email is not valid");
    }
    

    const normalizedEmail = normalizeRecoveryEmail(email);

    if (!isValidEmail(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
    }

    const config = getRateLimitConfig();
    const ip = clientIp(request);
    // Per-email limits are keyed by IP + email so an attacker from one IP
    // cannot exhaust another user's recovery quota from a different IP.
    const emailIpSubject = subjectHash("forgot:email", `${ip}|${normalizedEmail}`);

    // Unknown addresses use the same per-IP subject strategy.
    const rules = [
      createRule(
        "forgot:email:cooldown",
        emailIpSubject,
        config.forgot.emailCooldownMax,
        config.forgot.emailCooldownWindowSeconds
      ),
      createRule(
        "forgot:email",
        emailIpSubject,
        config.forgot.emailMax,
        config.forgot.emailWindowSeconds
      ),
      createRule(
        "forgot:email:day",
        emailIpSubject,
        config.forgot.emailDailyMax,
        config.forgot.emailDailyWindowSeconds
      ),
      createRule(
        "forgot:ip",
        subjectHash("forgot:ip", ip),
        config.forgot.ipMax,
        config.forgot.ipWindowSeconds
      ),
      createRule(
        "forgot:ip:day",
        subjectHash("forgot:ip:day", ip),
        config.forgot.ipDailyMax,
        config.forgot.ipDailyWindowSeconds
      )
    ];

    if (!(await applyRateLimit(response, rules))) {
      return;
    }

    // Count requests that pass local limits, including unknown addresses, so
    // this cross-IP issuance budget does not reveal account existence.
    const issuanceRule = createRule(
      "forgot:account:issuance:day",
      subjectHash("forgot:account:issuance:day", normalizedEmail),
      config.forgot.accountIssuanceDailyMax,
      config.forgot.accountIssuanceDailyWindowSeconds,
      { enforceWhenDisabled: true }
    );

    if (!(await applyRateLimit(response, [issuanceRule]))) {
      return;
    }

    const otpSecret = process.env.OTP_SECRET;

    if (!otpSecret || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      console.error("Password reset email configuration is missing");
      return response.status(500).send("Email service is not configured");
    }

    const user = await db.get(
      `SELECT user_id FROM users WHERE LOWER(email) = ?`,
      [normalizedEmail]
    );

    // Same response whether the email exists or not
    const genericMessage =
        "If the email is registered, an OTP will be sent.";

      if (!user) {
        return response.status(200).send(genericMessage);
    }

    
    // Keep an unexpired code usable across repeated requests. The transaction
    // serializes concurrent requests so they cannot rotate each other's OTP.
    const issuance = await initializedb.withTransaction(
      async (transactionDb, { commit, rollback }) => {
        const createdAt = Date.now();
        const activeReset = await transactionDb.get(
          `SELECT expires_at
             FROM password_resets
            WHERE user_id = ?`,
          [user.user_id]
        );

        if (
          activeReset &&
          Number(activeReset.expires_at) > createdAt
        ) {
          await rollback();
          return { created: false };
        }

        const otp = crypto.randomInt(100000, 1000000).toString();
        const otpHash = crypto
          .createHmac("sha256", otpSecret)
          .update(otp)
          .digest("hex");
        const expiresAt = createdAt + 10 * 60 * 1000;

        await transactionDb.run(
          `INSERT INTO password_resets
           (user_id, otp_hash, expires_at, attempts, created_at)
           VALUES (?, ?, ?, 0, ?)
           ON CONFLICT(user_id)
           DO UPDATE SET
             otp_hash = excluded.otp_hash,
             expires_at = excluded.expires_at,
             attempts = 0,
             created_at = excluded.created_at`,
          [user.user_id, otpHash, expiresAt, createdAt]
        );

        await commit();
        return { created: true, otp, otpHash };
      }
    );

    if (!issuance.created) {
      return response.status(200).send(genericMessage);
    }

    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });

    try {
      await transporter.sendMail({
        from: `"Homi" <${process.env.EMAIL_USER}>`,
        to: normalizedEmail,
        subject: "Homi - Password Reset OTP",
        text: `Your Homi password reset OTP is ${issuance.otp}. It expires in 10 minutes. Do not share this OTP with anyone.`
      });
    } catch (emailError) {
      await db.run(
        `DELETE FROM password_resets
          WHERE user_id = ? AND otp_hash = ?`,
        [user.user_id, issuance.otpHash]
      );
      throw emailError;
    }

    return response.status(200).send(genericMessage);

  } catch (err) {
    console.error("Forgot password error:", err.message);
    return response.status(500).send("Unable to process password reset");
  }
};





// Reset Password - Verify OTP and Update Password

const resetPassword = async (request, response) => {
  try {
    const { email, otp, newPassword } = request.body || {};

    // Validate input
    if (
      typeof email !== "string" ||
      typeof otp !== "string" ||
      typeof newPassword !== "string" ||
      !email.trim() ||
      !otp.trim() ||
      !newPassword
    ) {
      return response.status(400).send("All required fields must be valid");
    }

    const normalizedEmail = normalizeRecoveryEmail(email);

    if (!isValidEmail(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
    }

    if (!/^\d{6}$/.test(otp)) {
      return response.status(400).send("OTP must contain 6 digits");
    }

    if (newPassword.length < 8 || /\s/.test(newPassword)) {
      return response.status(400).send(
        "Password must be at least 8 characters and contain no spaces"
      );
    }

    const otpSecret = process.env.OTP_SECRET;

    if (!otpSecret) {
      console.error("OTP_SECRET is not configured");
      return response.status(500).send("Server configuration error");
    }

    const config = getRateLimitConfig();
    const ip = clientIp(request);
    // Per-email limits are keyed by IP + email so an attacker from one IP
    // cannot exhaust another user's recovery quota from a different IP.
    const emailIpSubject = subjectHash("reset:email", `${ip}|${normalizedEmail}`);

    // Count every verification attempt, independent of the per-OTP counter,
    // so requesting a fresh OTP cannot reset the guess budget.
    const rules = [
      createRule(
        "reset:email",
        emailIpSubject,
        config.reset.emailMax,
        config.reset.emailWindowSeconds
      ),
      createRule(
        "reset:email:day",
        emailIpSubject,
        config.reset.emailDailyMax,
        config.reset.emailDailyWindowSeconds
      ),
      createRule(
        "reset:ip",
        subjectHash("reset:ip", ip),
        config.reset.ipMax,
        config.reset.ipWindowSeconds
      )
    ];
    // This normalized-email HMAC budget spans IPs and OTPs; only a successful
    // password reset clears it before its fixed 24-hour expiry.
    const accountFailureRule = createRule(
      "reset:account:failure:day",
      subjectHash("reset:account:failure:day", normalizedEmail),
      config.reset.accountFailureDailyMax,
      config.reset.accountFailureDailyWindowSeconds,
      { enforceWhenDisabled: true }
    );

    if (!(await applyRateLimit(response, rules))) {
      return;
    }

    const failureBudget = await runLimiter(response, () =>
      peek(accountFailureRule)
    );

    if (!failureBudget) {
      return;
    }

    if (!failureBudget.allowed) {
      return response.status(400).send("Invalid or expired OTP");
    }

    // Hash the new password outside the transaction so the database
    // connection is not held while bcrypt runs.
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    // Start transaction to prevent simultaneous OTP usage
    return await initializedb.withTransaction(async (db, { commit, rollback }) => {
    const resetRecord = await db.get(
      `SELECT pr.user_id, pr.otp_hash, pr.expires_at, pr.attempts
       FROM password_resets pr
       INNER JOIN users u ON u.user_id = pr.user_id
       WHERE LOWER(u.email) = ?`,
      [normalizedEmail]
    );

    if (!resetRecord) {
      await rollback();

      return response.status(400).send("Invalid or expired OTP");
    }

    const currentFailureBudget = await peekWithDb(
      db,
      accountFailureRule
    );

    if (!currentFailureBudget.allowed) {
      await rollback();

      return response.status(400).send("Invalid or expired OTP");
    }

    // Check expiry
    if (Date.now() >= resetRecord.expires_at) {
      await consumeWithDb(db, accountFailureRule);
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [resetRecord.user_id]
      );

      await commit();

      return response.status(400).send("Invalid or expired OTP");
    }

    // Check attempt limit
    if (resetRecord.attempts >= 5) {
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [resetRecord.user_id]
      );

      await commit();

      return response.status(400).send("Invalid or expired OTP");
    }

    // Generate HMAC of submitted OTP
    const submittedHash = crypto
      .createHmac("sha256", otpSecret)
      .update(otp)
      .digest("hex");

    const storedHashBuffer = Buffer.from(resetRecord.otp_hash, "hex");
    const submittedHashBuffer = Buffer.from(submittedHash, "hex");

    const isValidOTP =
      storedHashBuffer.length === submittedHashBuffer.length &&
      crypto.timingSafeEqual(storedHashBuffer, submittedHashBuffer);

    if (!isValidOTP) {
      const failedAttempt = await consumeWithDb(db, accountFailureRule);

      if (!failedAttempt.allowed) {
        await rollback();

        return response.status(400).send("Invalid or expired OTP");
      }

      const newAttempts = resetRecord.attempts + 1;

      if (newAttempts >= 5) {
        await db.run(
          `DELETE FROM password_resets WHERE user_id = ?`,
          [resetRecord.user_id]
        );
      } else {
        await db.run(
          `UPDATE password_resets
           SET attempts = ?
           WHERE user_id = ?`,
          [newAttempts, resetRecord.user_id]
        );
      }

      await commit();

      return response.status(400).send("Invalid or expired OTP");
    }

    // Update password and advance the token version in one statement. Every
    // JWT issued before this reset carries the old version and is rejected by
    // the authentication middleware on its next request.
    await db.run(
      `UPDATE users
       SET password = ?, token_version = token_version + 1
       WHERE user_id = ?`,
      [hashedPassword, resetRecord.user_id]
    );

    // A password reset proves the previous credential should no longer be
    // trusted. Any pending address change dies with it, together with its
    // queued verification code. This runs inside the same transaction so the
    // reset and the invalidation commit or roll back together.
    await emailChangeService.invalidatePendingEmailChanges(
      db,
      resetRecord.user_id,
      "password_reset"
    );

    // OTP can never be reused
    await db.run(
      `DELETE FROM password_resets WHERE user_id = ?`,
      [resetRecord.user_id]
    );

    await resetWithDb(db, {
      bucket: accountFailureRule.bucket,
      subject: accountFailureRule.subject
    });

    await commit();

    try {
      await resetWithDb(db, {
        bucket: "reset:email",
        subject: emailIpSubject
      });
    } catch (resetError) {
      // The password is already changed; a failed counter cleanup must not
      // turn a successful reset into an error.
      console.error("Rate-limit reset failed:", resetError.message);
    }

    return response.status(200).send(
      "Password reset successfully"
    );
    });

  } catch (err) {
    if (initializedb.isTransactionConflict(err)) {
      return response.status(503).send("Unable to process, please retry");
    }

    console.error("Reset password error:", err.message);
    return response.status(500).send("Unable to reset password");
  }
};


//GET Authenticated customer profile

const getUser = async (request, response) => {
  try {
    const db = await initializedb();
    const user_id = request.user_id;

    const getUser = `SELECT name,user_name,email,phone
                        FROM users
                        WHERE user_id = ?`;

    const user = await db.get(getUser, [user_id]);
    if (!user) {
      
      return response.status(404).send("User not Found");
    } 
    
    return response.status(200).json(user);
    
  } catch (err) {
    console.error("Get Profile error :" , err.message)
    return response.status(500).send("Unable to retreve Profile");
  }
};


// patch update the User

const updateUser = async (request, response) => {
  try {
    const db = await initializedb();
    const userId = request.user_id;
    const body = request.body;

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return response.status(400).send("Invalid request body");
    }

    // Email is intentionally excluded: address changes require the verified
    // email-change workflow so a stolen session cannot redirect the account.
    const allowedFields = [
      "name",
      "user_name",
      "phone",
    ];

    const entries = Object.entries(body);

    if (entries.length === 0) {
      return response.status(400).send("Cannot update empty profile");
    }

    const updates = {};

    // Validate and normalize all fields
    for (const [key, value] of entries) {
      if (!allowedFields.includes(key)) {
        return response.status(400).send(`Invalid field: ${key}`);
      }

      if (typeof value !== "string" || !value.trim()) {
        return response.status(400).send(
          `${key} must be a non-empty string`
        );
      }

      const normalizedValue = value.trim();

      if (key === "phone") {
        if (!/^\d{10}$/.test(normalizedValue)) {
          return response.status(400).send("Invalid mobile number");
        }

        updates.phone = normalizedValue;
      } 
      else {
        updates[key] = normalizedValue;
      }
    }

    const setClause = Object.keys(updates)
      .map((key) => `${key} = ?`)
      .join(", ");

    const values = Object.values(updates);

    const query = `
      UPDATE users
      SET ${setClause}
      WHERE user_id = ?
    `;

    const result = await db.run(query, [...values, userId]);

    if (result.changes === 0) {
      return response.status(404).send("User not found");
    }

    return response.status(200).send("Profile updated successfully");

  } catch (err) {
    if (err.message.includes("UNIQUE constraint failed: users.user_name")) {
      return response.status(409).send("Username already exists");
    }

    // The case-insensitive index reports itself by name, while the legacy
    // column constraint reports users.email. Both mean "address taken".
    if (
      err.message.includes("UNIQUE constraint failed: users.email") ||
      err.message.includes("ux_users_email_lower")
    ) {
      return response.status(409).send("Email already exists");
    }

    console.error("Patch profile error:", err.message);
    return response.status(500).send("Unable to update profile");
  }
};


// Email change workflow (current password + verification of the new address)

const requestEmailChange = async (request, response) => {
  try {
    const result = await emailChangeService.requestEmailChange(
      request.user_id,
      request.body || {},
      { ip: clientIp(request) }
    );

    if (typeof result.retryAfterSeconds === "number") {
      response.set("Retry-After", String(result.retryAfterSeconds));
    }

    return response.status(result.status).json(result.body);
  } catch (err) {
    console.error("Request email change error:", err.message);
    return response
      .status(500)
      .json({ message: "Unable to process email change request" });
  }
};

const verifyEmailChange = async (request, response) => {
  try {
    const result = await emailChangeService.verifyEmailChange(
      request.user_id,
      request.body || {},
      { ip: clientIp(request) }
    );

    if (typeof result.retryAfterSeconds === "number") {
      response.set("Retry-After", String(result.retryAfterSeconds));
    }

    return response.status(result.status).json(result.body);
  } catch (err) {
    console.error("Verify email change error:", err.message);
    return response
      .status(500)
      .json({ message: "Unable to verify email change" });
  }
};

const cancelEmailChange = async (request, response) => {
  try {
    const result = await emailChangeService.cancelEmailChange(request.user_id);

    return response.status(result.status).json(result.body);
  } catch (err) {
    console.error("Cancel email change error:", err.message);
    return response
      .status(500)
      .json({ message: "Unable to cancel email change" });
  }
};


module.exports = {
  createUser,
  resendRegistrationVerification,
  verifyRegistrationEmail,
  getUser,
  loginUser,
  updateUser,
  forgotPassword,
  resetPassword,
  requestEmailChange,
  verifyEmailChange,
  cancelEmailChange,
  normalizeRecoveryEmail
};
