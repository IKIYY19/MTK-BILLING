/**
 * Records per-customer PPPoE traffic counters so the portal can show a
 * real bandwidth trend instead of stale RADIUS numbers.
 */
const logger = require("../utils/logger");
const billing = require("../services/billingData");
const routerManager = require("../services/routerConnectionManager");

let started = false;
let busy = false;

async function collect() {
  if (busy || !global.dbAvailable || !global.db) {return;}
  busy = true;
  try {
    const subs = await billing.listSubscriptions();
    const seen = new Set();
    for (const sub of subs) {
      if (!sub.pppoe_username || !sub.mikrotik_connection_id) {continue;}
      if (seen.has(sub.customer_id)) {continue;}
      seen.add(sub.customer_id);
      try {
        const interfaces = await routerManager.print(
          sub.mikrotik_connection_id, "/interface",
          "name,rx-byte,tx-byte",
        );
        const pppoe = interfaces.find(
          (i) => i.name === `<pppoe-${sub.pppoe_username}>`,
        );
        if (!pppoe) {continue;}
        await global.db.query(
          `INSERT INTO customer_traffic_snapshots (customer_id, rx_bytes, tx_bytes)
           VALUES ($1, $2, $3)`,
          [sub.customer_id,
           Number(pppoe["rx-byte"] || 0),
           Number(pppoe["tx-byte"] || 0)],
        );
      } catch (error) {
        logger.warn("[CustomerTraffic] snapshot failed", {
          customer: sub.customer_id, error: error.message,
        });
      }
    }
    // Keep 24 hours of one-minute samples per customer.
    await global.db.query(
      `DELETE FROM customer_traffic_snapshots
       WHERE recorded_at < NOW() - INTERVAL '24 hours'`,
    );
  } finally {
    busy = false;
  }
}

function startCron() {
  if (started) {return false;}
  started = true;
  setTimeout(collect, 30_000).unref?.();
  setInterval(collect, 60_000).unref?.();
  logger.info("[CustomerTraffic] Snapshot scheduler enabled (1m)");
  return true;
}

module.exports = { startCron, collect };
