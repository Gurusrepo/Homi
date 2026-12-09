const initializedb = require("../database/database");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const crypto = require("crypto");  // built-in module
const nodemailer = require("nodemailer"); // mail otp verification

const emailChangeService = require("../services/emailChangeService");

// Email validation
const isValidEmail = (email) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

// register user

const createUser = async (request, response) => {
  try {
    const db = await initializedb();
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

    const hashedPassword = await bcrypt.hash(password, 10);

    const createUserQuery = `INSERT INTO users(name,user_name,email,password,phone)
                            VALUES(?,?,?,?,?)`;

    await db.run(createUserQuery, [
      name.trim(),
      user_name.trim(),
      email.trim().toLowerCase(),
      hashedPassword,
      phone.trim(),
    ]);

    return response.status(201).send("User created Successfully");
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

    const getUserQuery = `SELECT user_id, password, is_active, token_version
                            FROM users
                            WHERE user_name = ?`;

    const getUser = await db.get(getUserQuery, [user_name.trim()]);

    // Compare the password even for inactive accounts so the response does
    // not reveal whether the account exists but is deactivated.
    const passwordMatches = getUser
      ? await bcrypt.compare(password, getUser.password)
      : false;

    if (!getUser ||
        Number(getUser.is_active) !== 1 ||
        !passwordMatches
      ) {
        return response.status(401).send("Invalid username or password");
    }

    const secret = process.env.JWT_SECRET;

    if (!secret){
        console.error("JWT_SECRET is not configured");
        return response.status(500).send("Server configuration error");
    }

    const token = jwt.sign(
      {
        user_id: getUser.user_id,
        token_version: getUser.token_version
      },
      secret,
      {expiresIn : "1h"} //token expire
    );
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
    

    const normalizedEmail = email.trim().toLowerCase();

    if (!isValidEmail(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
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

    
    const otp = crypto.randomInt(100000, 1000000).toString();

    const otpSecret = process.env.OTP_SECRET;

    if (!otpSecret || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      console.error("Password reset email configuration is missing");
      return response.status(500).send("Email service is not configured");
    }

    const otpHash = crypto
      .createHmac("sha256", otpSecret)
      .update(otp)
      .digest("hex");

    const createdAt = Date.now();
    const expiresAt = createdAt + 10 * 60 * 1000;

    await db.run(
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
        text: `Your Homi password reset OTP is ${otp}. It expires in 10 minutes. Do not share this OTP with anyone.`
      });
    } catch (emailError) {
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [user.user_id]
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

    const normalizedEmail = email.trim().toLowerCase();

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

    // Check expiry
    if (Date.now() >= resetRecord.expires_at) {
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [resetRecord.user_id]
      );

      await commit();

      return response.status(400).send("OTP has expired");
    }

    // Check attempt limit
    if (resetRecord.attempts >= 5) {
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [resetRecord.user_id]
      );

      await commit();

      return response.status(429).send(
        "Maximum OTP attempts reached. Request a new OTP."
      );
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

      return response.status(400).send(
        newAttempts >= 5
          ? "Maximum OTP attempts reached. Request a new OTP."
          : "Invalid OTP"
      );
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

    await commit();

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
      request.body || {}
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
      request.body || {}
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
  getUser,
  loginUser,
  updateUser,
  forgotPassword,
  resetPassword,
  requestEmailChange,
  verifyEmailChange,
  cancelEmailChange
};
