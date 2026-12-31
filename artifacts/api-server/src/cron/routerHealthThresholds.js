/**
 * Proactive router health thresholds with auto-resolving alerts.
 * Checks CPU, memory, disk/flash, IP pool utilisation and PPPoE server state.
 */
const logger = require("../utils/logger");
const opsAlert = require("../services/opsAlertService");
const { withSystemTenant } = require("../db/tenantScope");

const CPU_MAX = 85;
const MEM_MAX = 90;
const DISK_MAX = 90;
const FLASH_MIN_BYTES = 100 * 1024 * 1024;
const POOL_MAX_PCT = 85;

let started = false;
let busy = false;

function poolCapacity(ranges) {
  let total = 0;
  for (const part of String(ranges || "").split(",")) {
    const [start, end] = part.trim().split("-");
    if (!start || !end) {continue;}
    const a = start.split(".").map(Number);
    const b = end.split(".").map(Number);
    if (a.length !== 4 || b.length !== 4) {continue;}
    const n = (ip) => ((ip[0] << 24) >>> 0) + (ip[1] << 16) + (ip[2] << 8) + ip[3];
    const diff = n(b) - n(a) + 1;
    if (diff > 0 && diff < 1_000_000) {total += diff;}
  }
  return total;
}

async function checkConnection(conn, manager) {
  const issues = [];
  const resource = await manager.print(conn.id, "/system/resource",
    ".id,cpu-load,free-memory,total-memory,free-hdd-space,total-hdd-space");
  const r = resource[0] || {};
  const cpu = Number(r["cpu-load"] || 0);
  const memTotal = Number(r["total-memory"] || 0);
  const memFree = Number(r["free-memory"] || 0);
  const diskTotal = Number(r["total-hdd-space"] || 0);
  const diskFree = Number(r["free-hdd-space"] || 0);
  if (cpu >= CPU_MAX) {issues.push(`CPU ${cpu}%`);}
  if (memTotal > 0 && (1 - memFree / memTotal) * 100 >= MEM_MAX) {issues.push("Memory >= 90%");}
  if (diskTotal > 0 && (1 - diskFree / diskTotal) * 100 >= DISK_MAX) {issues.push("Disk >= 90%");}
  if (diskFree > 0 && diskFree < FLASH_MIN_BYTES) {issues.push(`Free flash ${Math.round(diskFree / 1048576)} MB`);}

  const pools = await manager.print(conn.id, "/ip/pool", ".id,name,ranges").catch(() => []);
  const used = await manager.print(conn.id, "/ip/pool/used", ".id,pool").catch(() => []);
  const countByPool = {};
  for (const row of used) {
    const k = row.pool || "";
    countByPool[k] = (countByPool[k] || 0) + 1;
  }
  for (const pool of pools) {
    const cap = poolCapacity(pool.ranges);
    if (cap <= 0) {continue;}
    const usedCount = countByPool[pool.name] || 0;
    const pct = (usedCount / cap) * 100;
    if (pct >= POOL_MAX_PCT) {issues.push(`Pool ${pool.name} ${pct.toFixed(0)}% full`);}
  }

  const pppoe = await manager.print(conn.id, "/interface/pppoe-server/server",
    ".id,disabled").catch(() => []);
  if (pppoe.length > 0 && pppoe.every((p) => String(p.disabled) === "true")) {
    issues.push("PPPoE server disabled");
  }
  return issues;
}

async function run() {
  if (busy || !global.dbAvailable || !global.db) {return { checked: 0, issues: 0 };}
  busy = true;
  let checked = 0;
  let issueCount = 0;
  try {
    await withSystemTenant(async () => {
      const manager = require("../services/routerConnectionManager");
      const conns = await global.db.query("SELECT id, name FROM mikrotik_connections");
      for (const conn of conns.rows) {
        checked += 1;
        let issues;
        try {
          issues = await checkConnection(conn, manager);
        } catch {
          continue; // Router offline handled by reachability alerts.
        }
        const title = `Router health warning — ${conn.name}`;
        if (issues.length > 0) {
          issueCount += issues.length;
          await opsAlert
            .send(title, issues.join("; "), "warning",
              `router-health-${conn.id}`, "router_health")
            .catch(() => {});
        } else {
          await global.db.query(
            `UPDATE alerts SET status='resolved', resolved_at=NOW()
             WHERE status='open' AND alert_type='router_health' AND title = $1`,
            [title],
          ).catch(() => {});
        }
      }
    });
  } catch (error) {
    logger.warn("[RouterHealthThresholds] check failed", { error: error.message });
  } finally {
    busy = false;
  }
  return { checked, issues: issueCount };
}

function startCron() {
  if (started) {return false;}
  started = true;
  setTimeout(() => run().catch(() => {}), 30_000).unref?.();
  setInterval(() => run().catch(() => {}), 60_000).unref?.();
  logger.info("[RouterHealthThresholds] Scheduler enabled (60s)");
  return true;
}

module.exports = { run, startCron };
