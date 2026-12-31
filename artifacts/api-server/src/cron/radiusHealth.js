/**
 * Active FreeRADIUS health check.
 *
 * Sends a minimal RADIUS Access-Request and expects any reply (Access-Reject
 * is fine — it proves the server is alive and responding). Also checks the
 * router-side RADIUS client status. Raises/resolves an ops alert so outages
 * are visible and automatically cleared on recovery.
 */
const dgram = require("dgram");
const crypto = require("crypto");
const logger = require("../utils/logger");
const opsAlert = require("../services/opsAlertService");

let started = false;
let busy = false;

function buildAccessRequest(secret) {
  const user = Buffer.from("radius-healthcheck");
  const attr = Buffer.concat([Buffer.from([1, user.length + 2]), user]);
  const pkt = Buffer.alloc(20 + attr.length);
  pkt[0] = 1; // Access-Request
  pkt[1] = Math.floor(Math.random() * 255) + 1;
  pkt.writeUInt16BE(pkt.length, 2);
  crypto.randomBytes(16).copy(pkt, 4);
  attr.copy(pkt, 20);
  return pkt;
}

function probe(host, port, secret, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let done = false;
    const finish = (ok, detail) => {
      if (done) {return;}
      done = true;
      try { sock.close(); } catch {}
      resolve({ ok, detail });
    };
    sock.once("message", () => finish(true, "reply"));
    sock.once("error", (e) => finish(false, e.message));
    sock.setTimeout(timeoutMs, () => finish(false, "timeout"));
    sock.send(buildAccessRequest(secret), port, host, (err) => {
      if (err) {finish(false, err.message);}
    });
  });
}

async function run() {
  if (busy) {return { ok: true, skipped: true };}
  busy = true;
  try {
    const host = process.env.RADIUS_SERVER || "radius";
    const port = Number(process.env.RADIUS_AUTH_PORT || process.env.RADIUS_PORT || 1812);
    const secret = process.env.RADIUS_SECRET || "";
    const result = await probe(host, port, secret);
    if (!result.ok) {
      logger.warn("[RadiusHealth] FreeRADIUS not responding", { host, port, detail: result.detail });
      await opsAlert
        .send(
          "FreeRADIUS not responding",
          `No reply from ${host}:${port} (${result.detail}). PPPoE authentication will fail.`,
          "critical", "radius-health", "radius_health",
        )
        .catch(() => {});
      return { ok: false, detail: result.detail };
    }

    // Check router-side RADIUS client if connections exist.
    if (global.dbAvailable && global.db) {
      const conns = await global.db.query("SELECT id, name FROM mikrotik_connections");
      const manager = require("../services/routerConnectionManager");
      for (const conn of conns.rows) {
        try {
          const radii = await manager.print(conn.id, "/radius", ".id,address,status");
          for (const r of radii) {
            if (/unreachable|failed|error/i.test(r.status || "")) {
              await opsAlert
                .send(
                  `Router RADIUS unreachable — ${conn.name}`,
                  `RADIUS client ${r.address} reports: ${r.status}`,
                  "critical", `radius-router-${conn.id}`, "radius_health",
                )
                .catch(() => {});
            } else {
              await global.db.query(
                `UPDATE alerts SET status='resolved', resolved_at=NOW()
                 WHERE status='open' AND alert_type='radius_health'
                   AND title = $1`,
                [`Router RADIUS unreachable — ${conn.name}`],
              ).catch(() => {});
            }
          }
        } catch {
          // Router offline handled by reachability alerts.
        }
      }
    }

    await global.db?.query(
      `UPDATE alerts SET status='resolved', resolved_at=NOW()
       WHERE status='open' AND alert_type='radius_health'
         AND title='FreeRADIUS not responding'`,
    ).catch(() => {});
    return { ok: true };
  } catch (error) {
    logger.warn("[RadiusHealth] check failed", { error: error.message });
    return { ok: false, detail: error.message };
  } finally {
    busy = false;
  }
}

function startCron() {
  if (started) {return false;}
  started = true;
  setTimeout(() => run().catch(() => {}), 15_000).unref?.();
  setInterval(() => run().catch(() => {}), 60_000).unref?.();
  logger.info("[RadiusHealth] Scheduler enabled (60s)");
  return true;
}

module.exports = { run, startCron };
