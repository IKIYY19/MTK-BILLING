/**
 * One-click / post-provision full synchronization of a MikroTik router with
 * the billing database: PPPoE secrets, profiles, payment wall and RADIUS users.
 */
const logger = require("../utils/logger");
const { withSystemTenant } = require("../db/tenantScope");

async function fullSync(connectionId, options = {}) {
  const result = {
    connectionId,
    subscriptions: 0,
    synced: 0,
    failed: [],
    wallReady: false,
    radiusReady: false,
  };
  if (!connectionId) {
    throw new Error("connectionId is required");
  }

  await withSystemTenant(async () => {
    const billing = require("./billingData");
    const provisioning = require("./mikrotikProvisioning");
    const radiusSync = require("./radiusSync");

    // 1. Ensure payment-wall infrastructure exists on the router.
    try {
      if (String(process.env.PPPOE_PAYMENT_WALL_ENABLED || "").toLowerCase() === "true") {
        await provisioning.ensurePaymentWall(connectionId);
      }
      result.wallReady = true;
    } catch (error) {
      result.failed.push(`payment-wall: ${error.message}`);
    }

    // 2. Sync every subscription attached to this router.
    const subs = await billing.listSubscriptions();
    const target = subs.filter(
      (s) => s.mikrotik_connection_id === connectionId && s.pppoe_username,
    );
    result.subscriptions = target.length;

    for (const sub of target) {
      try {
        const expanded = await billing.getSubscriptionById(sub.id);
        if (!expanded) {
          continue;
        }
        await provisioning.reconcileSubscription(expanded, { clearWall: true });
        if (await radiusSync.isRadiusEnabled()) {
          // upsertRadiusUser handles both active and payment-wall states
          // without writing Auth-Type=Reject (which would block the portal).
          await radiusSync.upsertRadiusUser(expanded);
        }
        result.synced += 1;
      } catch (error) {
        result.failed.push(`${sub.pppoe_username}: ${error.message}`);
        logger.warn("[FullSync] subscription failed", {
          username: sub.pppoe_username, error: error.message,
        });
      }
    }
    result.radiusReady = await radiusSync.isRadiusEnabled();
  });

  if (!options.silent) {
    logger.info("[FullSync] completed", {
      connectionId,
      synced: result.synced,
      failed: result.failed.length,
    });
  }
  return result;
}

module.exports = { fullSync };
