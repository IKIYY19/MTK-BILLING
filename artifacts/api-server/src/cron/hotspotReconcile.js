/**
 * Hotspot payment reconciliation.
 * Re-queries Daraja for pending/failed hotspot STK sessions so a delayed or
 * discarded callback cannot leave a paid customer without service.
 */

const logger = require("../utils/logger");

async function reconcilePendingHotspotPayments() {
  if (!global.dbAvailable || !global.db) {
    return { checked: 0 };
  }
  const captiveHotspot = require("../services/captiveHotspot");
  const paymentsRouter = require("../routes/payments");
  const { withSystemTenant } = require("../db/tenantScope");

  return withSystemTenant(async () => {
    const result = await global.db.query(
      `SELECT id, checkout_request_id, status
       FROM captive_hotspot_sessions
       WHERE checkout_request_id IS NOT NULL
         AND status IN ('pending', 'initiating', 'failed')
       ORDER BY created_at DESC LIMIT 50`,
    );
    let checked = 0;
    let activated = 0;
    for (const session of result.rows) {
      try {
        const mpesa = await paymentsRouter.getMpesaService();
        const verification = await mpesa.checkStkStatus(session.checkout_request_id);
        const updated = await captiveHotspot.handleProviderVerification(
          session.checkout_request_id,
          verification,
        );
        checked += 1;
        if (updated && updated.status === "authorized") {
          activated += 1;
        }
      } catch (error) {
        logger.warn("[HotspotReconcile] Session check failed", {
          id: session.id,
          error: error.message,
        });
      }
    }
    if (checked > 0) {
      logger.info("[HotspotReconcile] Completed", { checked, activated });
    }
    return { checked, activated };
  });
}

function startCron() {
  const interval = 60 * 1000;
  setTimeout(() => reconcilePendingHotspotPayments().catch(() => {}), 30 * 1000);
  setInterval(() => reconcilePendingHotspotPayments().catch(() => {}), interval);
  logger.info("[HotspotReconcile] Cron started (every 1 min)");
}

module.exports = { reconcilePendingHotspotPayments, startCron };
