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

        // If the customer already has enough prepaid credit, renew from credit
        // instead of suspending them.
        const price = Number(expanded.plan?.price || 0);
        const creditRes = expanded.customer_id
          ? await global.db.query(
              "SELECT balance FROM customer_credits WHERE customer_id = $1",
              [expanded.customer_id],
            )
          : { rows: [] };
        const balance = Number(creditRes.rows[0]?.balance || 0);
        if (price > 0 && balance >= price) {
          const validity = require("../services/validity");
          const minutes = validity.totalMinutes(expanded.plan || {}) || 30 * 1440;
          const base = new Date();
          const newEnd = new Date(base.getTime() + minutes * 60000).toISOString();
          const remaining = balance - price;
          await global.db.query(
            `UPDATE customer_credits SET balance = $1, updated_at = CURRENT_TIMESTAMP
             WHERE customer_id = $2`,
            [remaining, expanded.customer_id],
          );
          await global.db.query(
            `INSERT INTO customer_credit_transactions
               (id, customer_id, type, amount, balance_after, reference)
             VALUES ($1, $2, 'debit', $3, $4, 'Auto-renewal at expiry')`,
            [require("uuid").v4(), expanded.customer_id, price, remaining],
          );
          await global.db.query(
            "UPDATE subscriptions SET status = 'active', end_date = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
            [newEnd, sub.id],
          );
          const renewed = { ...expanded, status: 'active', end_date: newEnd };
          if (renewed.mikrotik_connection_id && renewed.pppoe_username) {
            await mikrotikProvisioning.reconcileSubscription(renewed, { clearWall: true }).catch(() => {});
          }
          if (await radiusSync.isRadiusEnabled()) {
            await radiusSync.upsertRadiusUser(renewed).catch(() => {});
          }
          logger.info("[Expiry] renewed from credit", {
            id: sub.id, username: renewed.pppoe_username, end_date: newEnd,
          });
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
      // Also recover suspended accounts that hold enough prepaid credit
      // (e.g. a payment arrived while active, then expiry suspended them).
      const creditSubs = await global.db.query(
        `SELECT s.* FROM subscriptions s
         JOIN customer_credits cc ON cc.customer_id = s.customer_id
         JOIN service_plans p ON p.id = s.plan_id
         WHERE s.status = 'suspended' AND cc.balance >= p.price AND p.price > 0`,
      );
      for (const sub of creditSubs.rows) {
        const expanded = await billing.getSubscriptionById(sub.id);
        if (!expanded || expanded.status !== 'suspended') {continue;}
        const price = Number(expanded.plan?.price || 0);
        const validity = require("../services/validity");
        const minutes = validity.totalMinutes(expanded.plan || {}) || 30 * 1440;
        const newEnd = new Date(Date.now() + minutes * 60000).toISOString();
        const creditRes = await global.db.query(
          "SELECT balance FROM customer_credits WHERE customer_id = $1",
          [expanded.customer_id],
        );
        const balance = Number(creditRes.rows[0]?.balance || 0);
        if (balance < price) {continue;}
        const remaining = balance - price;
        await global.db.query(
          `UPDATE customer_credits SET balance = $1, updated_at = CURRENT_TIMESTAMP
           WHERE customer_id = $2`,
          [remaining, expanded.customer_id],
        );
        await global.db.query(
          `INSERT INTO customer_credit_transactions
             (id, customer_id, type, amount, balance_after, reference)
           VALUES ($1, $2, 'debit', $3, $4, 'Credit activation')`,
          [require("uuid").v4(), expanded.customer_id, price, remaining],
        );
        await global.db.query(
          "UPDATE subscriptions SET status = 'active', end_date = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
          [newEnd, sub.id],
        );
        const active = { ...expanded, status: 'active', end_date: newEnd };
        if (active.mikrotik_connection_id && active.pppoe_username) {
          await mikrotikProvisioning.reconcileSubscription(active, { clearWall: true }).catch(() => {});
        }
        if (await radiusSync.isRadiusEnabled()) {
          await radiusSync.upsertRadiusUser(active).catch(() => {});
        }
        expired += 1;
        logger.info("[Expiry] activated suspended account from credit", {
          id: sub.id, username: active.pppoe_username,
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
  setTimeout(() => run().catch(() => {}), 3_000).unref?.();
  setInterval(() => run().catch(() => {}), 5_000).unref?.();
  logger.info("[Expiry] Scheduler enabled (5s)");
  return true;
}

module.exports = { run, startCron };
