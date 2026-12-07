/**
 * Enforces the tenant platform subscription at the API boundary.
 *
 * - Trial/grace/active tenants work normally.
 * - Suspended tenants are read-only (GET only) until they pay.
 * - Basic tenants above the client/revenue limits cannot add new clients;
 *   existing service keeps running and they are asked to upgrade.
 *
 * Super admins and unauthenticated/public endpoints are never blocked.
 */

const jwt = require("jsonwebtoken");
const { JWT_SECRET } = require("./auth");
const tenantBilling = require("../services/tenantBillingService");

const skippedPrefixes = [
  "/auth/",
  "/tenant-billing/",
  "/public/",
  "/payments/mpesa/callback",
  "/payments/mpesa/c2b",
];

function isClientCreation(req) {
  if (req.method !== "POST") {
    return false;
  }
  return (
    /^\/customers(?:\/|$)/.test(req.path) ||
    /^\/billing\/customers(?:\/|$)/.test(req.path)
  );
}

async function tenantBillingGuard(req, res, next) {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      return next();
    }
    let decoded;
    try {
      decoded = jwt.verify(header.slice(7), JWT_SECRET);
    } catch {
      return next(); // authenticate() reports invalid tokens
    }
    if (!decoded.tenant_id || decoded.step) {
      return next(); // super admin or 2FA challenge
    }
    if (skippedPrefixes.some((prefix) => req.path.startsWith(prefix))) {
      return next();
    }

    const status = await tenantBilling.getStatus(decoded.tenant_id);
    req.tenantBilling = status;

    if (status.is_read_only && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      return res.status(403).json({
        error:
          "Your trial and grace period have ended. The account is read-only until you pay.",
        code: "TENANT_READ_ONLY",
        billing: status,
      });
    }

    if (status.needs_upgrade && isClientCreation(req)) {
      return res.status(402).json({
        error: `${status.upgrade_reason}. Upgrade to the Ksh ${status.prices.pro}/month Pro plan to add more clients.`,
        code: "TENANT_UPGRADE_REQUIRED",
        billing: status,
      });
    }
    return next();
  } catch (error) {
    // Billing must never take down the API — fail open on internal errors.
    return next();
  }
}

module.exports = { tenantBillingGuard };
