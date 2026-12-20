/**
 * Safety net for RADIUS authentication.
 *
 * A suspended subscription writes Auth-Type=Reject into radcheck. If an
 * account becomes active again through any path that forgets to clear it,
 * the customer is rejected by FreeRADIUS even though billing says active.
 * This worker detects that mismatch and repairs it, then raises an alert.
 */
const logger = require("../utils/logger");
const billing = require("../services/billingData");
const radiusSync = require("../services/radiusSync");
const opsAlert = require("../services/opsAlertService");
const { withSystemTenant } = require("../db/tenantScope");

let started = false;
let busy = false;

async function heal() {
  if (busy || !global.dbAvailable || !global.db) {
    return { repaired: 0 };
  }
  busy = true;
  let repaired = 0;
  try {
    await withSystemTenant(async () => {
      const subscriptions = await billing.listSubscriptions();
      const active = subscriptions.filter(
        (s) => s.status === "active" && s.pppoe_username,
      );
      for (const sub of active) {
        const rejected = await global.db.query(
          `SELECT id FROM radcheck
           WHERE username = $1 AND attribute = 'Auth-Type' AND value = 'Reject'`,
          [sub.pppoe_username],
        );
        if (!rejected.rows.length) {
          continue;
        }
        const expanded = await billing.getSubscriptionById(sub.id);
        if (!expanded || expanded.status !== "active") {
          continue;
        }
        await radiusSync.reconcileRadiusUser(expanded);
        repaired += 1;
        logger.info("[RadiusSelfHeal] restored RADIUS user", {
          username: sub.pppoe_username,
          subscription: sub.id,
        });
        await opsAlert
          .send(
            "RADIUS user auto-restored",
            `${sub.pppoe_username} had Auth-Type=Reject while its subscription was active. It was repaired automatically.`,
            "warning",
            `radius-self-heal-${sub.id}`,
            "radius_self_heal",
          )
          .catch(() => {});
      }
    });
  } catch (error) {
    logger.warn("[RadiusSelfHeal] check failed", { error: error.message });
  } finally {
    busy = false;
  }
  return { repaired };
}

function startCron() {
  if (started) {
    return false;
  }
  started = true;
  setTimeout(() => heal().catch(() => {}), 120_000).unref?.();
  setInterval(() => heal().catch(() => {}), 5 * 60 * 1000).unref?.();
  logger.info("[RadiusSelfHeal] Scheduler enabled (5m)");
  return true;
}

module.exports = { startCron, heal };
