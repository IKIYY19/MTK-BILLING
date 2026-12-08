const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const { authenticator } = require("otplib");
const QRCode = require("qrcode");
const {
  JWT_SECRET,
  authenticate,
  clearSessionActivity,
} = require("../middleware/auth");
const JWT_EXPIRES = process.env.JWT_EXPIRES || "7d";
const logger = require("../utils/logger");
const { authLimiter } = require("../middleware/rateLimiter");
const { audit } = require("../utils/audit");
const { OAuth2Client } = require("google-auth-library");
const ldapAuth = require("../services/ldapAuth");
const opsAlertService = require("../services/opsAlertService");

router.use(audit.authRequestMiddleware);

// Lazy db getter - avoids requiring pg at module load time
const getDb = () => (global.dbAvailable ? global.db : require("../db/memory"));
const publicRegistrationEnabled =
  process.env.ALLOW_PUBLIC_REGISTRATION === "true";

// ─── Login lockout (per email + IP) ───
// Stops credential stuffing even when requests come from different IPs over
// time. In-memory state is fine for a single app container.
const loginAttempts = new Map();
const MAX_FAILED_LOGINS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;

function loginKey(email, req) {
  return `${String(email || "").trim().toLowerCase()}:${req.ip}`;
}

function lockedFor(key) {
  const entry = loginAttempts.get(key);
  if (!entry) {return 0;}
  if (entry.lockedUntil && entry.lockedUntil > Date.now()) {
    return Math.ceil((entry.lockedUntil - Date.now()) / 1000);
  }
  if (entry.since && Date.now() - entry.since > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
  }
  return 0;
}

function recordFailedAttempt(key) {
  const entry = loginAttempts.get(key) || { count: 0, since: Date.now(), lockedUntil: 0 };
  if (Date.now() - entry.since > LOGIN_WINDOW_MS) {
    entry.count = 0;
    entry.since = Date.now();
  }
  entry.count += 1;
  if (entry.count >= MAX_FAILED_LOGINS) {
    entry.lockedUntil = Date.now() + LOGIN_LOCK_MS;
  }
  loginAttempts.set(key, entry);
  return entry.count;
}

function clearFailedAttempts(key) {
  loginAttempts.delete(key);
}

function loginFailure(req, res, key, status, error) {
  const count = recordFailedAttempt(key);
  opsAlertService.recordFailedLogin(req, req.body?.email);
  audit.userLoginFailed(req.body?.email, req);
  if (count >= MAX_FAILED_LOGINS) {
    logger.warn("Login locked after repeated failures", {
      email: req.body?.email, ip: req.ip, count,
    });
  }
  return res.status(status).json({
    error,
    ...(count >= MAX_FAILED_LOGINS
      ? { retry_after_seconds: Math.ceil(LOGIN_LOCK_MS / 1000) }
      : {}),
  });
}

// ─── REGISTER ───
router.post("/register", authLimiter, async (req, res) => {
  try {
    if (!publicRegistrationEnabled) {
      return res.status(403).json({
        error: "Public registration is disabled. Contact your ISP administrator.",
      });
    }

    if (!req.tenantId) {
      return res.status(400).json({
        error: "Registration is only available through your ISP's configured domain.",
      });
    }

    const db = getDb();
    const { email, password, name } = req.body;
    if (!email || !password || !name)
      {return res
        .status(400)
        .json({ error: "email, password, and name required" });}
    if (String(password).length < 12)
      {return res.status(400).json({ error: "Password must be at least 12 characters" });}

    const userRole = "customer";

    const existing = await db.query("SELECT id FROM users WHERE email = $1", [
      email,
    ]);
    if (existing.rows.length > 0)
      {return res.status(409).json({ error: "Email already exists" });}

    const hash = await bcrypt.hash(password, 10);
    const tid = req.tenantId;
    const result = await db.query(
      `INSERT INTO users (id, email, password_hash, name, role, tenant_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, email, name, role, tenant_id, created_at`,
      [uuidv4(), email, hash, name, userRole, tid],
    );

    const token = jwt.sign(
      {
        id: result.rows[0].id,
        email: result.rows[0].email,
        role: result.rows[0].role,
        tenant_id: result.rows[0].tenant_id,
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES },
    );

    logger.info("User registered", {
      email,
      userId: result.rows[0].id,
      role: userRole,
    });
    audit.userCreated(
      result.rows[0],
      { id: "system", name: "Self-registration", role: "system" },
      req,
    );

    res.status(201).json({ user: result.rows[0], token });
  } catch (e) {
    logger.error("Registration error", {
      error: e.message,
      email: req.body.email,
    });
    res.status(500).json({ error: e.message || String(e) });
  }
});

// ─── LOGIN ───
router.post("/login", authLimiter, async (req, res) => {
  try {
    const db = getDb();
    const { email, password } = req.body;
    if (!email || !password)
      {return res.status(400).json({ error: "email and password required" });}
    const normalizedEmail = String(email).trim().toLowerCase();
    const attemptKey = loginKey(normalizedEmail, req);
    const lockedSeconds = lockedFor(attemptKey);
    if (lockedSeconds) {
      return res.status(429).json({
        error: "Too many failed login attempts. Try again later.",
        retry_after_seconds: lockedSeconds,
      });
    }

    const user = await db.query("SELECT * FROM users WHERE email = $1", [
      normalizedEmail,
    ]);
    if (user.rows.length === 0) {
      const ldapUser = await ldapAuth.authenticateUser(email, password);
      if (ldapUser) {
        const defaultTenant = await db.query("SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1").catch(() => ({ rows: [] }));
        const tenantId = defaultTenant.rows[0]?.id || null;
        const newId = uuidv4();
        const hash = await bcrypt.hash(password, 10);
        await db.query(
          `INSERT INTO users (id, email, password_hash, name, role, tenant_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
           ON CONFLICT (email) DO UPDATE SET name = $4, role = $5`,
          [newId, email, hash, ldapUser.name || email, ldapUser.role, tenantId]
        );
        const newUser = await db.query("SELECT * FROM users WHERE email = $1", [email]);

        const ldapToken = jwt.sign(
          { id: newUser.rows[0].id, email: newUser.rows[0].email, role: newUser.rows[0].role, tenant_id: tenantId },
          JWT_SECRET, { expiresIn: JWT_EXPIRES },
        );
        await audit.userLogin(newUser.rows[0], req);
        clearFailedAttempts(attemptKey);
        logger.info("LDAP user logged in", { email, role: newUser.rows[0].role, ip: req.ip });
        return res.json({ token: ldapToken, user: { id: newUser.rows[0].id, email, name: newUser.rows[0].name, role: newUser.rows[0].role }, ldap: true });
      }

      logger.warn("Login failed - user not found", { email, ip: req.ip });
      return loginFailure(req, res, attemptKey, 401, "Invalid credentials");
    }

    const valid = await bcrypt.compare(password, user.rows[0].password_hash);
    if (!valid) {
      const ldapUser = await ldapAuth.authenticateUser(email, password);
      if (ldapUser) {
        if (user.rows[0].two_factor_enabled) {
          const code = req.body.two_factor_code;
          if (!code) {
            await audit.userLoginChallenge(user.rows[0], req);
            return res.status(200).json({
              requires_2fa: true,
              temp_token: jwt.sign(
                { id: user.rows[0].id, step: "2fa" },
                JWT_SECRET,
                { expiresIn: "5m" },
              ),
            });
          }
          const ldapCodeValid = authenticator.verify({
            token: code,
            secret: user.rows[0].two_factor_secret,
          });
          if (!ldapCodeValid) {
            return loginFailure(req, res, attemptKey, 401, "Invalid 2FA code");
          }
        }
        if (user.rows[0].email_verified === false) {
          return res.status(403).json({
            error: "Verify your email before signing in",
            requires_verification: true,
            email: user.rows[0].email,
          });
        }
        const token = jwt.sign(
          { id: user.rows[0].id, email: user.rows[0].email, role: user.rows[0].role, tenant_id: user.rows[0].tenant_id },
          JWT_SECRET, { expiresIn: JWT_EXPIRES },
        );
        await audit.userLogin(user.rows[0], req);
        clearFailedAttempts(attemptKey);
        logger.info("LDAP fallback login", { email, role: user.rows[0].role, ip: req.ip });
        return res.json({ token, user: { id: user.rows[0].id, email, name: user.rows[0].name, role: user.rows[0].role }, ldap: true });
      }

      logger.warn("Login failed - invalid password", {
        email,
        userId: user.rows[0].id,
        ip: req.ip,
      });
      return loginFailure(req, res, attemptKey, 401, "Invalid credentials");
    }

    if (user.rows[0].email_verified === false) {
      return res.status(403).json({
        error: "Verify your email before signing in",
        requires_verification: true,
        email: user.rows[0].email,
      });
    }

    // Check 2FA
    if (user.rows[0].two_factor_enabled) {
      const { two_factor_code } = req.body;
      if (!two_factor_code) {
        await audit.userLoginChallenge(user.rows[0], req);
        return res.status(200).json({
          requires_2fa: true,
          temp_token: jwt.sign(
            { id: user.rows[0].id, step: "2fa" },
            JWT_SECRET,
            { expiresIn: "5m" },
          ),
        });
      }

      const isValid = authenticator.verify({
        token: two_factor_code,
        secret: user.rows[0].two_factor_secret,
      });

      if (!isValid) {
        return loginFailure(req, res, attemptKey, 401, "Invalid 2FA code");
      }
    }

    clearFailedAttempts(attemptKey);
    await db.query(
      "UPDATE users SET last_login_at = CURRENT_TIMESTAMP, is_online = true WHERE id = $1",
      [user.rows[0].id],
    );

    const token = jwt.sign(
      {
        id: user.rows[0].id,
        email: user.rows[0].email,
        role: user.rows[0].role,
        tenant_id: user.rows[0].tenant_id,
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES },
    );

    logger.info("User logged in", {
      email,
      userId: user.rows[0].id,
      role: user.rows[0].role,
      ip: req.ip,
    });
    audit.userLogin(
      {
        id: user.rows[0].id,
        email: user.rows[0].email,
        name: user.rows[0].name,
        role: user.rows[0].role,
      },
      req,
    );

    opsAlertService.recordLogin(req, user.rows[0].email).catch(() => {});

    res.json({
      user: {
        id: user.rows[0].id,
        email: user.rows[0].email,
        name: user.rows[0].name,
        role: user.rows[0].role,
      },
      token,
    });
  } catch (e) {
    await audit.userLoginError(req);
    logger.error("Login error", { error: e.message, email: req.body.email });
    res.status(500).json({ error: e.message });
  }
});

// ─── CHANGE PASSWORD (self-service) ───
router.post("/change-password", authenticate, authLimiter, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    if (!current_password || !new_password) {
      return res.status(400).json({ error: "current_password and new_password are required" });
    }
    if (String(new_password).length < 12) {
      return res.status(400).json({ error: "New password must be at least 12 characters" });
    }
    const db = getDb();
    const result = await db.query("SELECT * FROM users WHERE id = $1", [req.user?.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }
    const user = result.rows[0];
    if (user.google_id && !user.password_hash) {
      return res.status(400).json({ error: "This account uses Google sign-in" });
    }
    const valid = await bcrypt.compare(current_password, user.password_hash || "");
    if (!valid) {
      await audit.userLoginFailed(user.email, req);
      return res.status(401).json({ error: "Current password is incorrect" });
    }
    const hash = await bcrypt.hash(new_password, 12);
    await db.query(
      "UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
      [hash, user.id],
    );
    logger.info("Password changed", { userId: user.id, ip: req.ip });
    audit.userUpdated?.(user, { password_hash: user.password_hash }, { password_hash: hash }, req);
    res.json({ success: true });
  } catch (e) {
    logger.error("Change password error", { error: e.message, userId: req.user?.id });
    res.status(500).json({ error: "Could not change password" });
  }
});

// ─── LOGOUT ───
router.post("/logout", async (req, res) => {
  try {
    const db = getDb();
    const authHeader = req.headers.authorization;
    let loggedOutUser = null;

    if (authHeader?.startsWith("Bearer ")) {
      try {
        const decoded = jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
        loggedOutUser = decoded;

        clearSessionActivity(decoded.id);
        // Set user as offline
        await db.query("UPDATE users SET is_online = false WHERE id = $1", [
          decoded.id,
        ]);

        logger.info("User logged out", {
          userId: decoded.id,
          email: decoded.email,
        });
      } catch (e) {
        // Token might be expired, but still try to proceed
        logger.warn("Logout with invalid token", { error: e.message });
      }
    }

    if (loggedOutUser) {
      await audit.userLogout(loggedOutUser, req);
    }
    res.json({ success: true });
  } catch (e) {
    logger.error("Logout error", { error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ─── GET ME ───
router.get("/me", async (req, res) => {
  try {
    const db = getDb();
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer "))
      {return res.status(401).json({ error: "No token" });}

    const decoded = jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
    const user = await db.query(
      "SELECT id, email, name, role, created_at, last_login_at FROM users WHERE id = $1",
      [decoded.id],
    );
    if (user.rows.length === 0)
      {return res.status(404).json({ error: "User not found" });}
    res.json(user.rows[0]);
  } catch (e) {
    res.status(401).json({ error: "Invalid token" });
  }
});

// ─── HEARTBEAT (update user activity) ───
router.post("/heartbeat", async (req, res) => {
  try {
    const db = getDb();
    const authHeader = req.headers.authorization;

    console.log("Heartbeat request received");
    console.log("Auth header:", authHeader ? "Present" : "Missing");

    if (!authHeader?.startsWith("Bearer ")) {
      console.log("Heartbeat failed: No valid auth header");
      return res.status(401).json({ error: "Unauthorized" });
    }

    const decoded = jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
    console.log("Heartbeat for user ID:", decoded.id, "Email:", decoded.email);

    const now = new Date();

    const result = await db.query(
      `UPDATE users
       SET last_seen = $1, is_online = true
       WHERE id = $2
       RETURNING id, email, is_online, last_seen`,
      [now.toISOString(), decoded.id],
    );

    console.log("Heartbeat update result:", result.rows[0]);

    res.json({ success: true, last_seen: now.toISOString() });
  } catch (e) {
    console.error("Heartbeat error:", e.message);
    console.error("Heartbeat error stack:", e.stack);
    res.status(500).json({ error: "Failed to update activity" });
  }
});

// ─── 2FA SETUP ─── Generate secret and QR code
router.post("/2fa/setup", authenticate, async (req, res) => {
  try {
    const secret = authenticator.generateSecret();
    const db = getDb();

    await db.query("UPDATE users SET two_factor_secret = $1 WHERE id = $2", [
      secret,
      req.user.id,
    ]);

    const otpauth = authenticator.keyuri(
      req.user.email,
      "MikroTik Billing",
      secret,
    );
    const qrCode = await QRCode.toDataURL(otpauth);

    res.json({ secret, qrCode });
  } catch (e) {
    logger.error("2FA setup error", { error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ─── 2FA ENABLE ─── Verify setup code and enable 2FA
router.post("/2fa/enable", authenticate, async (req, res) => {
  try {
    const { code } = req.body;
    const db = getDb();
    const result = await db.query(
      "SELECT two_factor_secret FROM users WHERE id = $1",
      [req.user.id],
    );
    const secret = result.rows[0]?.two_factor_secret;
    console.log(
      "[2FA ENABLE] Secret from DB:",
      secret ? secret.substring(0, 10) + "..." : "MISSING",
    );
    console.log("[2FA ENABLE] Code received:", code);

    if (!secret) {return res.status(400).json({ error: "Setup 2FA first" });}

    const isValid = authenticator.verify({ token: code, secret });
    console.log("[2FA ENABLE] Verify result:", isValid);
    if (!isValid) {return res.status(400).json({ error: "Invalid code" });}

    await db.query("UPDATE users SET two_factor_enabled = true WHERE id = $1", [
      req.user.id,
    ]);
    opsAlertService.recordAdmin2FA(req, true).catch(() => {});
    res.json({ success: true });
  } catch (e) {
    logger.error("2FA enable error", { error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ─── 2FA DISABLE ─── Requires current code
router.post("/2fa/disable", authenticate, async (req, res) => {
  try {
    const { code } = req.body;
    const db = getDb();
    const result = await db.query(
      "SELECT two_factor_secret FROM users WHERE id = $1",
      [req.user.id],
    );
    const secret = result.rows[0]?.two_factor_secret;

    const isValid = authenticator.verify({ token: code, secret });
    if (!isValid) {return res.status(400).json({ error: "Invalid code" });}

    await db.query(
      "UPDATE users SET two_factor_enabled = false, two_factor_secret = NULL WHERE id = $1",
      [req.user.id],
    );
    opsAlertService.recordAdmin2FA(req, false).catch(() => {});
    res.json({ success: true });
  } catch (e) {
    logger.error("2FA disable error", { error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ─── 2FA STATUS ───
router.get("/2fa/status", authenticate, async (req, res) => {
  try {
    const result = await getDb().query(
      "SELECT two_factor_enabled FROM users WHERE id = $1",
      [req.user.id],
    );
    res.json({ enabled: result.rows[0]?.two_factor_enabled || false });
  } catch (e) {
    logger.error("2FA status error", { error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ─── GOOGLE OAUTH ───
router.post("/google", authLimiter, async (req, res) => {
  try {
    const { credential, signup } = req.body;
    if (!credential)
      {return res.status(400).json({ error: "Missing credential" });}
    // The signup page allows any verified Google account to register as a
    // customer; staff/admin sign-in stays restricted to the allowlist.
    const isSignup = signup === true;

    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId)
      {return res.status(500).json({ error: "Google OAuth not configured" });}

    const client = new OAuth2Client(clientId);
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: clientId,
    });
    const payload = ticket.getPayload();
    const { email, name, picture, sub: googleId } = payload;

    if (!email)
      {return res.status(400).json({ error: "Email not provided by Google" });}
    if (payload.email_verified !== true)
      {return res.status(403).json({ error: "Google email is not verified" });}

    const allowedDomains = (process.env.GOOGLE_ALLOWED_DOMAINS || "")
      .split(",")
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean);
    const emailDomain = email.split("@")[1]?.toLowerCase();
    const allowedEmails = (process.env.GOOGLE_ALLOWED_EMAILS || "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    const isAllowed =
      allowedDomains.includes(emailDomain) ||
      allowedEmails.includes(email.toLowerCase());

    const db = getDb();
    let user = await db.query("SELECT * FROM users WHERE email = $1", [email]);
    const linkedUser =
      user.rows.length > 0 && user.rows[0].google_id === googleId;

    // Refuse to silently re-bind an existing account to a different Google ID.
    if (
      user.rows.length > 0 &&
      user.rows[0].google_id &&
      user.rows[0].google_id !== googleId
    ) {
      logger.warn("Google sign-in rejected", {
        email, reason: "linked to a different Google account", isSignup,
      });
      return res.status(403).json({
        error: "This email is linked to a different Google account",
      });
    }
    // A verified Google token proves ownership of this email, so an existing
    // account may safely link it. New accounts still require the allowlist.
    if (!isSignup && !isAllowed && !linkedUser && user.rows.length === 0) {
      logger.warn("Google sign-in rejected", {
        email, reason: "account not allowlisted", isSignup,
      });
      return res.status(403).json({ error: "Google account is not allowed" });
    }

    if (user.rows.length === 0) {
      // Google signup creates a whole new tenant (ISP owner) with a trial.
      // Google login only creates users from an allowlisted email/domain.
      const id = uuidv4();
      const { withSystemTenant } = require("../db/tenantScope");
      const tenantBilling = require("./../services/tenantBillingService");
      let tenantId = req.tenantId || null;
      if (isSignup) {
        tenantId = await withSystemTenant(async () => {
          const base =
            String(name || email.split("@")[0])
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")
              .slice(0, 40) || "isp";
          const tenantUuid = uuidv4();
          await db.query(
            `INSERT INTO tenants (id, name, slug, company_name, email, is_active)
             VALUES ($1,$2,$3,$4,$5,true)`,
            [
              tenantUuid,
              `${name || email.split("@")[0]}'s ISP`,
              `${base}-${uuidv4().slice(0, 6)}`,
              name || email.split("@")[0],
              email,
            ],
          );
          return tenantUuid;
        });
      } else if (!tenantId) {
        const tenantResult = await db.query(
          "SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1",
        );
        tenantId = tenantResult.rows[0]?.id || null;
      }
      await withSystemTenant(async () => {
        await db.query(
          `INSERT INTO users (id, email, name, role, google_id, avatar_url, password_hash, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, '', $7)`,
          [
            id,
            email,
            name || email.split("@")[0],
            isSignup ? "admin" : "staff",
            googleId,
            picture || "",
            tenantId,
          ],
        );
        if (isSignup && tenantId) {
          await tenantBilling.ensureSubscription(tenantId);
        }
      });
      user = await db.query("SELECT * FROM users WHERE id = $1", [id]);
    } else {
      // Update google_id and avatar_url for existing user if not set
      if (!user.rows[0].google_id) {
        await db.query(
          "UPDATE users SET google_id = $1, avatar_url = $2 WHERE id = $3",
          [googleId, picture || "", user.rows[0].id],
        );
        user = await db.query("SELECT * FROM users WHERE id = $1", [
          user.rows[0].id,
        ]);
      }
    }

    if (user.rows[0].two_factor_enabled) {
      return res.status(403).json({
        error: "This account requires password login with two-factor authentication",
      });
    }

    // Update last login
    await db.query(
      "UPDATE users SET last_login_at = CURRENT_TIMESTAMP, is_online = true WHERE id = $1",
      [user.rows[0].id],
    );

    const token = jwt.sign(
      {
        id: user.rows[0].id,
        email: user.rows[0].email,
        role: user.rows[0].role,
        tenant_id: user.rows[0].tenant_id,
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES },
    );

    logger.info("Google OAuth login", {
      email,
      userId: user.rows[0].id,
      isNew: !user.rows[0].google_id,
    });

    res.json({
      user: {
        id: user.rows[0].id,
        email: user.rows[0].email,
        name: user.rows[0].name,
        role: user.rows[0].role,
        tenant_id: user.rows[0].tenant_id,
        picture: user.rows[0].avatar_url,
      },
      token,
    });
  } catch (e) {
    logger.error("Google OAuth error", {
      error: e.message,
      code: e.code,
      stack: e.stack?.slice(0, 600),
      isSignup,
    });
    res.status(500).json({ error: "OAuth failed" });
  }
});

module.exports = router;
module.exports.JWT_SECRET = JWT_SECRET;
module.exports.authenticate = authenticate;
