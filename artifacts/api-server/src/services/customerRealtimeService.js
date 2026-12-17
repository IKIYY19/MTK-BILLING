/**
 * Real-time customer data pulled from the customer's router.
 * Returns live PPPoE session, traffic counters, and connection status.
 */
const routerManager = require("./routerConnectionManager");
const billing = require("./billingData");

function parseUptime(text) {
  const s = String(text || "");
  let sec = 0;
  const d = s.match(/(\d+)d/); const h = s.match(/(\d+)h/);
  const m = s.match(/(\d+)m/); const secMatch = s.match(/(\d+)s/);
  if (d) {sec += Number(d[1]) * 86400;}
  if (h) {sec += Number(h[1]) * 3600;}
  if (m) {sec += Number(m[1]) * 60;}
  if (secMatch) {sec += Number(secMatch[1]);}
  return sec;
}

function gb(bytes) {
  return Number(bytes || 0) / 1073741824;
}

async function getRealtime(customerId) {
  const subs = await billing.listSubscriptions();
  const sub = subs.find((s) => s.customer_id === customerId) || null;
  const username = sub?.pppoe_username || null;
  const connectionId = sub?.mikrotik_connection_id || null;

  const base = {
    online: false,
    session: null,
    devices: [],
    traffic: { rx_bytes: 0, tx_bytes: 0, rx_gb: 0, tx_gb: 0, rx_packets: 0, tx_packets: 0 },
    router_online: false,
    plan_name: null,
    plan_price: 0,
    plan_quota_gb: 0,
    days_remaining: null,
    data_used_gb: 0,
    active_sessions: 0,
  };

  if (!sub) {return base;}
  const plan = sub.plan_id ? await billing.getPlanById(sub.plan_id) : null;
  base.plan_name = plan?.name || null;
  base.plan_price = Number(plan?.price || 0);
  base.plan_quota_gb = Number(plan?.quota_gb || 0);
  if (sub.end_date) {
    const diff = new Date(sub.end_date).getTime() - Date.now();
    base.days_remaining = diff > 0 ? Math.ceil(diff / 86400000) : 0;
  }

  try {
    const usage = await require("./radiusStore").getUsageReport(customerId, "month");
    base.data_used_gb = gb(usage?.total_bytes || 0);
  } catch {}

  if (!connectionId || !username) {return base;}

  try {
    const active = await routerManager.print(connectionId, "/ppp/active",
      "name,address,uptime,caller-id,session-id");
    const session = active.find((s) => s.name === username) || null;
    if (session) {
      base.online = true;
      base.router_online = true;
      base.active_sessions = active.filter((s) => s.name === username).length;
      base.session = {
        username: session.name,
        ip: session.address || null,
        mac: session["caller-id"] || null,
        uptime: session.uptime || null,
        connected_at: new Date(Date.now() - parseUptime(session.uptime) * 1000).toISOString(),
      };
      // The CPE itself is the only device visible from the ISP router; devices
      // behind its NAT are not discoverable via RouterOS.
      base.devices = [{
        name: "Your router",
        mac: session["caller-id"] || null,
        ip: session.address || null,
        type: "router",
        online: true,
      }];
    }
  } catch (error) {
    require("../utils/logger").warn("[CustomerRealtime] session read failed", {
      error: error.message,
    });
  }

  try {
    const interfaces = await routerManager.print(connectionId, "/interface",
      "name,type,running,rx-byte,tx-byte,rx-packet,tx-packet");
    const pppoe = interfaces.find((i) => i.name === `<pppoe-${username}>`) || null;
    if (pppoe) {
      base.traffic = {
        rx_bytes: Number(pppoe["rx-byte"] || 0),
        tx_bytes: Number(pppoe["tx-byte"] || 0),
        rx_gb: gb(pppoe["rx-byte"]),
        tx_gb: gb(pppoe["tx-byte"]),
        rx_packets: Number(pppoe["rx-packet"] || 0),
        tx_packets: Number(pppoe["tx-packet"] || 0),
      };
    }
  } catch {}

  return base;
}

module.exports = { getRealtime };
