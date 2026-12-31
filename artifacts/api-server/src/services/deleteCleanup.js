/**
 * Cleanup helpers ensuring deletes don't leave orphaned alerts, RADIUS
 * credentials or router secrets behind.
 */
const logger = require("../utils/logger");

async function cleanupRouter(connection) {
  if (!global.dbAvailable || !global.db || !connection) {return;}
  const { id, name, ip_address: ip } = connection;
  try {
    await global.db.query(
      `UPDATE alerts SET status = 'resolved', resolved_at = NOW()
       WHERE status = 'open' AND (
         connection_id = $1
         OR (alert_type IN ('router_alert', 'radius_health', 'router_health', 'router_drift')
             AND (title ILIKE $2 OR message ILIKE $3))
       )`,
      [id, `%${name || ""}%`, `%${ip || ""}%`],
    );
  } catch (error) {
    logger.warn("[Cleanup] router alerts failed", { error: error.message });
  }
  try {
    const ops = require("./opsAlertService");
    for (const key of [`router-down:${id}`, `router-up:${id}`]) {
      ops.healthState?.delete(key);
      ops.routerFailCounts?.delete(id);
      ops.routerOkCounts?.delete(id);
    }
  } catch {}
}

async function cleanupCustomer(customerId, usernames = []) {
  if (!global.dbAvailable || !global.db) {return;}
  const names = [...new Set(usernames.filter(Boolean))];

  // Remove RADIUS credentials so deleted customers cannot still authenticate.
  for (const username of names) {
    try {
      await global.db.query("DELETE FROM radcheck WHERE username = $1", [username]);
      await global.db.query("DELETE FROM radreply WHERE username = $1", [username]);
      await global.db.query("DELETE FROM radusergroup WHERE username = $1", [username]);
    } catch (error) {
      logger.warn("[Cleanup] RADIUS cleanup failed", { username, error: error.message });
    }
  }
  try {
    await global.db.query("DELETE FROM radcheck WHERE customer_id = $1", [customerId]);
    await global.db.query("DELETE FROM radreply WHERE customer_id = $1", [customerId]);
    await global.db.query("DELETE FROM customer_traffic_snapshots WHERE customer_id = $1", [customerId]);
  } catch {}

  // Best-effort removal of PPPoE secrets from linked routers.
  try {
    const subs = await global.db.query(
      "SELECT DISTINCT mikrotik_connection_id FROM subscriptions WHERE customer_id = $1 AND mikrotik_connection_id IS NOT NULL",
      [customerId],
    );
    const manager = require("./routerConnectionManager");
    for (const row of subs.rows) {
      for (const username of names) {
        try {
          await manager.executeCommand(row.mikrotik_connection_id, "/ppp/secret/remove", { numbers: username });
        } catch {}
      }
    }
  } catch {}

  // Resolve any customer-specific open alerts.
  try {
    await global.db.query(
      `UPDATE alerts SET status='resolved', resolved_at=NOW()
       WHERE status='open' AND message ILIKE $1`,
      [`%${names.join("%") || customerId}%`],
    );
  } catch {}
}

module.exports = { cleanupRouter, cleanupCustomer };
