/**
 * Detects drift between billing subscriptions and router PPPoE secrets,
 * then triggers a full sync only when something actually differs.
 */
const logger = require("../utils/logger");
const { withSystemTenant } = require("../db/tenantScope");

let started = false;
let busy = false;
const lastRepair = new Map();
const backoffUntil = new Map();

async function run() {
  if (busy || !global.dbAvailable || !global.db) {
    return { checked: 0, repaired: 0 };
  }
  busy = true;
  let checked = 0;
  let repaired = 0;
  try {
    await withSystemTenant(async () => {
      const manager = require("../services/routerConnectionManager");
      const billing = require("../services/billingData");
      const opsAlert = require("../services/opsAlertService");
      const fullSync = require("../services/routerFullSync").fullSync;

      const connections = await global.db.query(
        "SELECT id, name, ip_address FROM mikrotik_connections",
      );
      const subs = await billing.listSubscriptions();

      for (const conn of connections.rows) {
        if ((backoffUntil.get(conn.id) || 0) > Date.now()) {continue;}
        checked += 1;
        const target = subs.filter(
          (s) => s.mikrotik_connection_id === conn.id && s.pppoe_username,
        );
        if (target.length === 0) {
          continue;
        }
        let secrets;
        try {
          secrets = await manager.print(conn.id, "/ppp/secret",
            ".proplist=name,profile,disabled");
        } catch {
          // Router offline or saturated — back off to avoid hammering it.
          backoffUntil.set(conn.id, Date.now() + 60_000);
          continue;
        }
        const byName = new Map(secrets.map((s) => [s.name, s]));
        const drift = [];
        for (const sub of target) {
          const secret = byName.get(sub.pppoe_username);
          if (!secret) {
            drift.push(`${sub.pppoe_username}: missing`);
            continue;
          }
          if (String(secret.disabled) === "true") {
            drift.push(`${sub.pppoe_username}: disabled`);
          }
          const expectedProfile = sub.status === "active"
            ? (sub.pppoe_profile || "")
            : "payment-wall";
          if (expectedProfile && secret.profile && secret.profile !== expectedProfile) {
            drift.push(`${sub.pppoe_username}: profile ${secret.profile} -> ${expectedProfile}`);
          }
        }
        if (drift.length === 0) {
          continue;
        }
        // Cooldown prevents repair loops if a router rejects a profile.
        const now = Date.now();
        if (now - (lastRepair.get(conn.id) || 0) < 60_000) {
          continue;
        }
        lastRepair.set(conn.id, now);
        logger.warn("[RouterDrift] drift detected", {
          router: conn.name, drift,
        });
        const result = await fullSync(conn.id, { silent: true });
        if (result.failed.length === 0) {
          repaired += 1;
        }
        await opsAlert
          .send(
            "Router drift repaired",
            `${conn.name}: ${drift.join("; ")}. Full sync ${result.failed.length ? "had errors" : "completed"}.`,
            "warning",
            `router-drift-${conn.id}-${drift.join("|")}`,
            "router_drift",
          )
          .catch(() => {});
      }
    });
  } catch (error) {
    logger.warn("[RouterDrift] check failed", { error: error.message });
  } finally {
    busy = false;
  }
  return { checked, repaired };
}

function startCron() {
  if (started) {
    return false;
  }
  started = true;
  setTimeout(() => run().catch(() => {}), 3_000).unref?.();
  setInterval(() => run().catch(() => {}), 10_000).unref?.();
  logger.info("[RouterDrift] Scheduler enabled (10s)");
  return true;
}

module.exports = { run, startCron };
