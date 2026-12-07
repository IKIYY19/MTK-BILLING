/**
 * Email verification migrations for tenant signup.
 * Existing users default to verified so nobody is locked out by this change.
 */

const migrations = [
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT true`,
  `CREATE TABLE IF NOT EXISTS email_otps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL,
    code_hash VARCHAR(255) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_email_otps_email ON email_otps(email, created_at DESC)`,
];

async function runEmailOtpMigrations(db) {
  for (const migration of migrations) {
    try {
      await db.query(migration);
    } catch (error) {
      console.error("Email OTP migration failed:", error.message);
    }
  }
  console.log("Email OTP migrations completed");
}

module.exports = { migrations, runEmailOtpMigrations };
