/**
 * Six-digit email OTP verification for new tenant signups.
 * Codes expire after 10 minutes and allow at most 5 attempts.
 */

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { getDb } = require("../db");
const { withSystemTenant } = require("../db/tenantScope");

const OTP_MINUTES = 10;
const MAX_ATTEMPTS = 5;

function emailConfigured() {
  const from = process.env.EMAIL_FROM || "";
  return !!from && !from.includes("yourisp.com");
}

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

async function issueOtp(email, name) {
  const cleanEmail = String(email).trim().toLowerCase();
  if (!emailConfigured()) {
    throw Object.assign(
      new Error(
        "Email delivery is not configured on this server. Add SMTP_HOST, SMTP_USER, SMTP_PASSWORD and EMAIL_FROM in Dokploy, then redeploy.",
      ),
      { status: 503 },
    );
  }

  const code = generateCode();
  const hash = await bcrypt.hash(code, 10);
  await withSystemTenant(async () => {
    const db = getDb();
    await db.query("DELETE FROM email_otps WHERE email = $1", [cleanEmail]);
    await db.query(
      `INSERT INTO email_otps (email, code_hash, expires_at)
       VALUES ($1, $2, NOW() + ($3::int * INTERVAL '1 minute'))`,
      [cleanEmail, hash, OTP_MINUTES],
    );
  });

  const { sendEmail } = require("./email");
  const sent = await sendEmail({
    to: cleanEmail,
    subject: "Verify your Giraffe Billing account",
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
        <h2>Verify your email</h2>
        <p>Hello ${String(name || "there").replace(/[<>&]/g, "")},</p>
        <p>Enter this code to finish creating your billing account:</p>
        <div style="font-size:34px;letter-spacing:8px;font-weight:bold;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center">${code}</div>
        <p>This code expires in ${OTP_MINUTES} minutes. If you did not sign up, ignore this email.</p>
      </div>
    `,
  });

  if (!sent) {
    throw Object.assign(
      new Error(
        "The verification email could not be sent. Check the SMTP settings and try again.",
      ),
      { status: 502 },
    );
  }
  return { sent: true, expires_in_minutes: OTP_MINUTES };
}

async function verifyOtp(email, code) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const value = String(code || "").trim();
  if (!/^\d{6}$/.test(value)) {
    return { valid: false, reason: "Enter the 6-digit code" };
  }

  return withSystemTenant(async () => {
    const db = getDb();
    const result = await db.query(
      `SELECT * FROM email_otps WHERE email = $1 ORDER BY created_at DESC LIMIT 1`,
      [cleanEmail],
    );
    const otp = result.rows[0];
    if (!otp) {
      return { valid: false, reason: "No code found. Request a new one." };
    }
    if (new Date(otp.expires_at).getTime() < Date.now()) {
      return { valid: false, reason: "This code expired. Request a new one." };
    }
    if (otp.attempts >= MAX_ATTEMPTS) {
      return { valid: false, reason: "Too many attempts. Request a new code." };
    }
    if (!(await bcrypt.compare(value, otp.code_hash))) {
      await db.query("UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1", [
        otp.id,
      ]);
      return { valid: false, reason: "Incorrect code" };
    }
    await db.query("UPDATE users SET email_verified = true WHERE email = $1", [
      cleanEmail,
    ]);
    await db.query("DELETE FROM email_otps WHERE email = $1", [cleanEmail]);
    return { valid: true };
  });
}

async function userExistsUnverified(email) {
  return withSystemTenant(async () => {
    const db = getDb();
    const result = await db.query(
      "SELECT email_verified FROM users WHERE email = $1",
      [String(email || "").trim().toLowerCase()],
    );
    if (result.rows.length === 0) {
      return { exists: false, unverified: false };
    }
    return {
      exists: true,
      unverified: result.rows[0].email_verified === false,
    };
  });
}

module.exports = {
  issueOtp,
  verifyOtp,
  userExistsUnverified,
  emailConfigured,
  OTP_MINUTES,
};
