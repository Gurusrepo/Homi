const initializedb = require("../database/database");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const crypto = require("crypto");  // built-in module
const nodemailer = require("nodemailer"); // mail otp verification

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
      return response.status(400).send("Provide Every necessary informations");
    }

    if (! /^\d{10}$/.test(phone)){
      return response.status(400).send("Invalid Mobile Number")
    }

    if (/\s/.test(password)) {
      return response.status(400).send("Password must not contain spaces");
    }

    if ((password).length < 10) {
      return response.status(400).send("Password must be minimum 10 characters");
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const createUserQuery = `INSERT INTO users(name,user_name,email,password,phone)
                            VALUES(?,?,?,?,?)`;

    await db.run(createUserQuery, [
      name.trim(),
      user_name.trim(),
      email.trim(),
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
      err.message.includes("SQLITE_CONSTRAINT: UNIQUE constraint failed: users.email")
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
    
    if (/\s/.test(password)) {
      return response.status(400).send("Password must not contain spaces");
    }

    const getUserQuery = `SELECT user_id, password
                            FROM users
                            WHERE user_name = ?`;

    const getUser = await db.get(getUserQuery, [user_name.trim()]);

    if (!getUser || !await bcrypt.compare(password,getUser.password)){
      return response.status(401).send("Invalid Username or Password")
    }

    const secret = process.env.JWT_SECRET;

    if (!secret){
        console.error("JWT_SECRET is not configured");
        return response.status(500).send("Server configuration error");
    }

    const token = jwt.sign(
      { user_id: getUser.user_id},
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
      return response.status(400).send("Valid email is required");
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
    }

    const user = await db.get(
      `SELECT user_id FROM users WHERE LOWER(email) = ?`,
      [normalizedEmail]
    );

    // Same response whether the email exists or not
    if (!user) {
      return response.status(404).send("Email is not registered");
    }
    
    const genericMessage = "OTP sent successfully.";

    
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
  let transactionStarted = false;
  
  let db 

  try {

    db = await initializedb();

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
      return response.status(400).send("All fields are required");
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return response.status(400).send("Invalid email format");
    }

    if (!/^\d{6}$/.test(otp)) {
      return response.status(400).send("OTP must contain 6 digits");
    }

    if (newPassword.length < 10 || /\s/.test(newPassword)) {
      return response.status(400).send(
        "Password must be at least 10 characters and contain no spaces"
      );
    }

    const otpSecret = process.env.OTP_SECRET;

    if (!otpSecret) {
      console.error("OTP_SECRET is not configured");
      return response.status(500).send("Server configuration error");
    }

    // Start transaction to prevent simultaneous OTP usage
    await db.exec("BEGIN IMMEDIATE TRANSACTION");
    transactionStarted = true;

    const resetRecord = await db.get(
      `SELECT pr.user_id, pr.otp_hash, pr.expires_at, pr.attempts
       FROM password_resets pr
       INNER JOIN users u ON u.user_id = pr.user_id
       WHERE LOWER(u.email) = ?`,
      [normalizedEmail]
    );

    if (!resetRecord) {
      await db.exec("COMMIT");
      transactionStarted = false;

      return response.status(400).send("Invalid or expired OTP");
    }

    // Check expiry
    if (Date.now() >= resetRecord.expires_at) {
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [resetRecord.user_id]
      );

      await db.exec("COMMIT");
      transactionStarted = false;

      return response.status(400).send("OTP has expired");
    }

    // Check attempt limit
    if (resetRecord.attempts >= 5) {
      await db.run(
        `DELETE FROM password_resets WHERE user_id = ?`,
        [resetRecord.user_id]
      );

      await db.exec("COMMIT");
      transactionStarted = false;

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

      await db.exec("COMMIT");
      transactionStarted = false;

      return response.status(400).send(
        newAttempts >= 5
          ? "Maximum OTP attempts reached. Request a new OTP."
          : "Invalid OTP"
      );
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    // Update password
    await db.run(
      `UPDATE users SET password = ? WHERE user_id = ?`,
      [hashedPassword, resetRecord.user_id]
    );

    // OTP can never be reused
    await db.run(
      `DELETE FROM password_resets WHERE user_id = ?`,
      [resetRecord.user_id]
    );

    await db.exec("COMMIT");
    transactionStarted = false;

    return response.status(200).send(
      "Password reset successfully"
    );

  } catch (err) {
    if (transactionStarted && db) {
  try {
    await db.exec("ROLLBACK");
    } catch (rollbackError) {
    console.error("Rollback error:", rollbackError.message);
    }
  }

    console.error("Reset password error:", err.message);
    return response.status(500).send("Unable to reset password");
  }
};






//get all user for temporary

const getUsers = async (request, response) => {
  try {
    const db = await initializedb();
    const getUsers = `SELECT user_id, name, user_name, email, phone
                        FROM users`;

    const users = await db.all(getUsers);
    response.status(200).send(users);
  } catch (err) {
    console.error("Get User Error:" , err.message)
    response.status(500).send("Unabe to retrieve Users");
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

//update User







// patch update the User

const updateUser = async (request, response) => {
  try {
    const db = await initializedb();
    const userId = request.user_id;
    const body = request.body || {};

    const allowedFields = [
      "name",
      "user_name",
      "password",
      "email",
      "phone",
    ];

    const entries = Object.entries(body);

    if (entries.length === 0) {
      return response.status(400).send("Cannot update Empty");
    }

    // Validate all fields before changing the database
    for (const [key, value] of entries) {
      if (!allowedFields.includes(key)) {
        return response.status(400).send(`Invalid : ${key}`);
      }

      if (typeof value !== "string" || !value.trim()) {
        return response.status(400).send(`${key} must be a non-empty and can only have characters`);
      }

      if (key === "password" && value.length < 10) {
        return response.status(400).send("Password must be at least 10 characters");
      }
      if (key === "phone" && !/^\d{10}$/.test(value)) {
        return response.status(400).send("Invalid mobile number");
      }
      
      if (key === "password" && /\s/.test(value)) {
        return response.status(400).send("Password must not contain spaces");
      }
    }

    // Prepare all changes first
    const updates = {};

    for (const [key, value] of entries) {
      updates[key] =
        key === "password"
          ? await bcrypt.hash(value, 10)
          : value.trim();
    }

    // Column names come only from the allowlist above.
    // User-supplied values remain parameterized.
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
      return response.status(404).send("User not found or no changes made");
    }

    return response.status(200).send("Profile updated successfully");
  } catch (err) {
    if (err.message.includes("UNIQUE constraint failed: users.user_name")) {
      return response.status(409).send("Username already exists");
    }

    if (err.message.includes("UNIQUE constraint failed: users.email")) {
      return response.status(409).send("Email already exists");
    }

    console.error("Patch profile error:", err.message);
    return response.status(500).send("Unable to update profile");
  }
};


module.exports = {
  createUser,
  getUsers,
  getUser,
  loginUser,
  updateUser,
  forgotPassword,
  resetPassword
};
