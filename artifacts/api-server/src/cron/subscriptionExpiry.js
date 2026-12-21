/**
 * Enforce subscription expiry.
 *
 * Alerts alone leave expired accounts active, giving free internet. This
 * worker moves expired subscriptions to the payment wall so the customer
 * stays connected to the portal but cannot use the internet until they pay.
 */
const logger = require("../utils/logger");
const billing = require("../services/billingData");
const mikrotikProvisioning = require("../services/mikrotikProvisioning");
const radiusSync = require("../services/radiusSync");
const opsAlert = require("../services/opsAlertService");
const { withSystemTenant } = require("../db/tenantScope");

let started = false;
let busy = false;

async function run() {
  if (busy || !global.dbAvailable || !global.db) {
    return { expired: 0 };
  }
  busy = true;
  let expired = 0;
  try {
    await withSystemTenant(async () => {
      const result = await global.db.query(
        `SELECT * FROM subscriptions
         WHERE status = 'active' AND end_date IS NOT NULL AND end_date < NOW()`,
      );
      for (const sub of result.rows) {
        const expanded = await billing.getSubscriptionById(sub.id);
        if (!expanded || expanded.status !== 'active') {
          continue;
        }
        await global.db.query(
          "UPDATE subscriptions SET status = 'suspended', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
          [sub.id],
        );
        const suspended = { ...expanded, status: 'suspended' };

        if (suspended.mikrotik_connection_id && suspended.pppoe_username) {
          try {
            await mikrotikProvisioning.reconcileSubscription(suspended);
          } catch (error) {
            logger.warn("[Expiry] router wall failed", {
              id: sub.id, error: error.message,
            });
          }
        }

        if (await radiusSync.isRadiusEnabled()) {
          try {
            // upsertRadiusUser handles suspended accounts via the payment-wall
            // group; suspendRadiusUser would set Auth-Type=Reject and cut off
            // portal access entirely.
            await radiusSync.upsertRadiusUser(suspended);
          } catch (error) {
            logger.warn("[Expiry] RADIUS wall failed", {
              id: sub.id, error: error.message,
            });
          }
        }

        // Clear the open expiry escalation now that access is restricted.
        if (suspended.pppoe_username) {
          await global.db.query(
            `UPDATE alerts SET status = 'resolved', resolved_at = NOW()
             WHERE status = 'open'
               AND (alert_type = 'subscription_expired' OR alert_type = 'escalation')
               AND message ILIKE $1`,
            [`%${suspended.pppoe_username}%`],
          ).catch(() => {});
        }

        expired += 1;
        await opsAlert
          .send(
            "Subscription expired — moved to payment wall",
            `${suspended.pppoe_username || sub.id} expired at ${sub.end_date}. Access is now limited to the payment portal.`,
            "critical",
            `expiry-enforced-${sub.id}`,
            "subscription_expired",
          )
          .catch(() => {});
        logger.info("[Expiry] subscription moved to payment wall", {
          id: sub.id, username: suspended.pppoe_username,
        });
      }
    });
  } catch (error) {
    logger.warn("[Expiry] check failed", { error: error.message });
  } finally {
    busy = false;
  }
  return { expired };
}

function startCron() {
  if (started) {
    return false;
  }
  started = true;
  setTimeout(() => run().catch(() => {}), 60_000).unref?.();
  setInterval(() => run().catch(() => {}), 5 * 60 * 1000).unref?.();
  logger.info("[Expiry] Scheduler enabled (5m)");
  return true;
}

module.exports = { run, startCron };
