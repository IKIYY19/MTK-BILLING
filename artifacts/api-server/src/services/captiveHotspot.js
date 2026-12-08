const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");
const routerConnectionManager = require("./routerConnectionManager");
const { encrypt, decrypt } = require("../utils/encryption");
const logger = require("../utils/logger");

const TOKEN_BYTES = 32;
const MAX_ORIGINAL_URL_LENGTH = 2048;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function database() {
  if (!global.dbAvailable || !global.db) {
    throw new Error("Captive hotspot payments require the PostgreSQL database.");
  }
  return global.db;
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function normalizeMac(value) {
  const mac = String(value || "").trim().replace(/-/g, ":").toUpperCase();
  return /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) ? mac : null;
}

function parsePrivateIpv4(value) {
  const ip = String(value || "").trim();
  const parts = ip.split(".");
  if (
    parts.length !== 4 ||
    parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)
  ) {
    return null;
  }
  const [first, second] = parts.map(Number);
  if (
    first === 10 ||
    first === 192 && second === 168 ||
    first === 172 && second >= 16 && second <= 31
  ) {
    return parts.map(Number).join(".");
  }
  return null;
}

function validateRedirect(gatewayIp, linkLoginOnly) {
  const gateway = parsePrivateIpv4(gatewayIp);
  if (!gateway) {
    throw Object.assign(new Error("A private IPv4 hotspot gateway address is required."), {
      statusCode: 400,
    });
  }
  let loginUrl;
  try {
    loginUrl = new URL(String(linkLoginOnly || ""));
  } catch {
    throw Object.assign(new Error("The router login URL is invalid. Re-open the Wi-Fi sign-in page."), {
      statusCode: 400,
    });
  }
  if (
    loginUrl.protocol !== "http:" ||
    loginUrl.hostname !== gateway ||
    loginUrl.pathname !== "/login" ||
    loginUrl.username ||
    loginUrl.password
  ) {
    throw Object.assign(new Error("The router login URL does not match the captured gateway."), {
      statusCode: 400,
    });
  }
  return { gateway, loginUrl: loginUrl.toString() };
}

function safeOriginalUrl(value) {
  const original = String(value || "").trim();
  if (original.length > MAX_ORIGINAL_URL_LENGTH) {
    throw Object.assign(new Error("The original URL is too long."), { statusCode: 400 });
  }
  if (!original) {
    return "";
  }
  let parsed;
  try {
    parsed = new URL(original);
  } catch {
    throw Object.assign(new Error("The original destination URL is invalid."), { statusCode: 400 });
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw Object.assign(new Error("The original destination must be an HTTP or HTTPS URL."), {
      statusCode: 400,
    });
  }
  return original;
}

function money(value) {
  const result = Number(value);
  return Number.isFinite(result) ? Math.round(result * 100) : NaN;
}

async function recordEvent(tenantId, sessionId, eventType, details = {}) {
  await database().query(
    `INSERT INTO captive_hotspot_events (tenant_id, session_id, event_type, details)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [tenantId, sessionId, eventType, JSON.stringify(details)],
  );
}

async function getRouter(routerId, tenantId) {
  const result = await database().query(
    `SELECT id, tenant_id, name, ip_address, use_tunnel, wireguard_tunnel_ip
     FROM mikrotik_connections WHERE id = $1`,
    [routerId],
  );
  const router = result.rows[0];
  if (!router || (tenantId && router.tenant_id !== tenantId)) {
    return null;
  }
  return router;
}

/**
 * RouterOS does not always substitute $(link-login-only) into the hotspot HTML.
 * Fall back to the router's own hotspot address and build the login URL here.
 */
async function resolveHotspotGateway(routerId) {
  const manager = require("./routerConnectionManager");
  const servers = await manager.print(
    routerId,
    "/ip/hotspot",
    "name,interface,profile,disabled,invalid,ip-of-dns-name",
  );
  const server =
    servers.find((entry) => entry.disabled === "false" && entry.invalid === "false") ||
    servers.find((entry) => entry.invalid === "false");
  let gateway = server ? parsePrivateIpv4(server["ip-of-dns-name"]) : null;

  if (server && server.profile) {
    const profiles = await manager.print(routerId, "/ip/hotspot/profile", "name,hotspot-address");
    const profile = profiles.find((entry) => entry.name === server.profile);
    if (profile) {
      gateway = parsePrivateIpv4(profile["hotspot-address"]) || gateway;
    }
  }
  if (!gateway) {
    const profiles = await manager.print(routerId, "/ip/hotspot/profile", "name,hotspot-address");
    const usable = profiles.find(
      (entry) => parsePrivateIpv4(entry["hotspot-address"]) &&
        String(entry["hotspot-address"]) !== "0.0.0.0",
    );
    gateway = usable ? parsePrivateIpv4(usable["hotspot-address"]) : null;
  }
  if (!gateway) {
    throw Object.assign(
      new Error("The hotspot gateway could not be determined from the router."),
      { statusCode: 400 },
    );
  }
  return { gateway, loginUrl: `http://${gateway}/login` };
}

async function listPlans(routerId, tenantId) {
  const router = await getRouter(routerId, tenantId);
  if (!router || !router.tenant_id) {
    throw Object.assign(new Error("This hotspot router is not configured for a tenant."), {
      statusCode: 404,
    });
  }
  const result = await database().query(
    `SELECT id, name, description, speed_up, speed_down, price, quota_gb,
            validity_days, validity_hours, validity_minutes
     FROM service_plans
     WHERE tenant_id = $1 AND is_active = true AND plan_type = 'hotspot'
       AND price > 0 AND price = TRUNC(price)
     ORDER BY price ASC, name ASC`,
    [router.tenant_id],
  );
  return { router, plans: result.rows };
}

async function findActiveSession(routerId, macAddress) {
  const result = await database().query(
    `SELECT *
     FROM captive_hotspot_sessions
     WHERE router_id = $1 AND mac_address = $2 AND status = 'authorized'
       AND expires_at > CURRENT_TIMESTAMP
     ORDER BY expires_at DESC
     LIMIT 1`,
    [routerId, macAddress],
  );
  return result.rows[0] || null;
}

async function findOpenSession(routerId, macAddress) {
  const result = await database().query(
    `SELECT id, status
     FROM captive_hotspot_sessions
     WHERE router_id = $1 AND mac_address = $2
       AND status IN ('initiating', 'pending', 'payment_confirmed', 'provisioning', 'authorization_failed')
       AND created_at > CURRENT_TIMESTAMP - INTERVAL '15 minutes'
     ORDER BY created_at DESC LIMIT 1`,
    [routerId, macAddress],
  );
  return result.rows[0] || null;
}

async function createPendingSession({
  router,
  plan,
  macAddress,
  clientIp,
  gateway,
  originalUrl,
  loginUrl,
  phone,
}) {
  const id = uuidv4();
  const token = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const result = await database().query(
    `INSERT INTO captive_hotspot_sessions (
       id, tenant_id, router_id, plan_id, session_token_hash, mac_address,
       client_ip, gateway_ip, original_url, link_login_only, phone, amount, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'initiating')
     RETURNING id, amount, status`,
    [
      id,
      router.tenant_id,
      router.id,
      plan.id,
      tokenHash(token),
      macAddress,
      clientIp || null,
      gateway,
      originalUrl,
      loginUrl,
      phone,
      plan.price,
    ],
  );
  await recordEvent(router.tenant_id, id, "session.created", {
    routerId: router.id,
    planId: plan.id,
    macAddress,
  });
  return { ...result.rows[0], token };
}

async function attachCheckout(id, checkoutRequestId, providerResponse) {
  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET checkout_request_id = $2, provider_response = $3::jsonb,
         status = 'pending', updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status = 'initiating'
     RETURNING id, status`,
    [id, checkoutRequestId, JSON.stringify(providerResponse || {})],
  );
  if (!result.rows[0]) {
    throw new Error("The payment session could not be linked to the M-Pesa request.");
  }
  const session = await findByCheckoutRequestId(checkoutRequestId);
  await recordEvent(session.tenant_id, session.id, "payment.requested", {
    checkoutRequestId,
  });
}

async function markInitiationFailed(id, message) {
  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'failed', error_code = 'stk_push_failed', error_message = $2,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status = 'initiating'`,
    [id, String(message || "M-Pesa could not start the payment prompt.").slice(0, 500)],
  );
  if (result.rowCount) {
    const session = await database().query(
      "SELECT tenant_id FROM captive_hotspot_sessions WHERE id = $1",
      [id],
    );
    if (session.rows[0]) {
      await recordEvent(session.rows[0].tenant_id, id, "payment.push_failed", {
        error: String(message || "").slice(0, 300),
      });
    }
  }
}

async function findByCheckoutRequestId(checkoutRequestId) {
  const result = await database().query(
    "SELECT * FROM captive_hotspot_sessions WHERE checkout_request_id = $1 LIMIT 1",
    [checkoutRequestId],
  );
  return result.rows[0] || null;
}

async function findByToken(token, { routerId, macAddress, tenantId } = {}) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(String(token || ""))) {
    return null;
  }
  const result = await database().query(
    `SELECT s.*, p.name AS plan_name, p.speed_up, p.speed_down,
            p.validity_days, p.validity_hours, p.validity_minutes, p.quota_gb
     FROM captive_hotspot_sessions s
     JOIN service_plans p ON p.id = s.plan_id
     WHERE s.session_token_hash = $1 LIMIT 1`,
    [tokenHash(token)],
  );
  const session = result.rows[0] || null;
  if (
    session &&
    (session.router_id !== routerId ||
      session.mac_address !== macAddress ||
      tenantId && session.tenant_id !== tenantId)
  ) {
    return null;
  }
  return session;
}

async function noteStatusCheck(id) {
  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET last_checked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND (
       last_checked_at IS NULL OR last_checked_at < CURRENT_TIMESTAMP - INTERVAL '12 seconds'
     )
     RETURNING id`,
    [id],
  );
  return result.rows.length > 0;
}

async function recordProviderFailure(checkoutRequestId, code, message, providerResponse) {
  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'failed', error_code = $2, error_message = $3,
         provider_response = $4::jsonb, updated_at = CURRENT_TIMESTAMP
     WHERE checkout_request_id = $1 AND status IN ('pending', 'initiating', 'failed')
     RETURNING id, tenant_id`,
    [
      checkoutRequestId,
      String(code || "payment_failed").slice(0, 80),
      String(message || "The payment was not completed.").slice(0, 500),
      JSON.stringify(providerResponse || {}),
    ],
  );
  if (result.rows[0]) {
    await recordEvent(result.rows[0].tenant_id, result.rows[0].id, "payment.failed", {
      code,
      message: String(message || "").slice(0, 300),
    });
  }
}

async function markPaymentConfirmed(checkoutRequestId, verification) {
  const current = await findByCheckoutRequestId(checkoutRequestId);
  if (!current) {
    return null;
  }
  if (money(verification.amount) !== money(current.amount)) {
    const result = await database().query(
      `UPDATE captive_hotspot_sessions
       SET status = 'payment_review', error_code = 'amount_mismatch',
           error_message = 'The provider-confirmed amount does not match the selected package.',
           provider_response = $2::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE checkout_request_id = $1 AND status IN ('pending', 'initiating', 'failed')
       RETURNING id, tenant_id`,
      [checkoutRequestId, JSON.stringify(verification)],
    );
    if (result.rows[0]) {
      await recordEvent(result.rows[0].tenant_id, result.rows[0].id, "payment.review_required", {
        expectedAmount: Number(current.amount),
        receivedAmount: Number(verification.amount),
      });
    }
    return null;
  }
  if (!verification.mpesaReceipt) {
    return null;
  }
  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'payment_confirmed', mpesa_receipt = $2, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP),
         provider_response = $3::jsonb, error_code = NULL, error_message = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE checkout_request_id = $1 AND status IN ('pending', 'initiating', 'failed')
     RETURNING *`,
    [checkoutRequestId, verification.mpesaReceipt, JSON.stringify(verification)],
  );
  if (result.rows[0]) {
    await recordEvent(result.rows[0].tenant_id, result.rows[0].id, "payment.confirmed", {
      amount: Number(result.rows[0].amount),
      receipt: verification.mpesaReceipt,
    });
  }
  return result.rows[0] || findByCheckoutRequestId(checkoutRequestId);
}

async function handleProviderVerification(checkoutRequestId, verification) {
  const current = await findByCheckoutRequestId(checkoutRequestId);
  if (!current) {
    return null;
  }
  if (
    verification.resultCode !== undefined &&
    String(verification.resultCode) !== "0"
  ) {
    await recordProviderFailure(
      checkoutRequestId,
      `mpesa_${verification.resultCode}`,
      verification.description,
      verification,
    );
    return findByCheckoutRequestId(checkoutRequestId);
  }
  if (
    verification.success &&
    verification.mpesaReceipt &&
    money(verification.amount) === money(current.amount)
  ) {
    const paid = await markPaymentConfirmed(checkoutRequestId, verification);
    return authorizePaidSession(paid);
  }
  return current;
}

async function authorizePaidSession(session) {
  if (!session || !["payment_confirmed", "authorization_failed"].includes(session.status)) {
    return session;
  }
  const username = session.hotspot_username || `wifi_${session.id.replace(/-/g, "").slice(0, 16)}`;
  const password = session.hotspot_password_encrypted
    ? decrypt(session.hotspot_password_encrypted)
    : crypto.randomBytes(18).toString("base64url");
  if (!password) {
    throw new Error("Could not recover the encrypted hotspot credentials.");
  }
  const encryptedPassword = session.hotspot_password_encrypted || encrypt(password);
  const lock = await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'provisioning', hotspot_username = $2, hotspot_password_encrypted = $3,
         error_code = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status IN ('payment_confirmed', 'authorization_failed')
     RETURNING *`,
    [session.id, username, encryptedPassword],
  );
  const working = lock.rows[0];
  if (!working) {
    return findByCheckoutRequestId(session.checkout_request_id);
  }

  try {
    await recordEvent(working.tenant_id, working.id, "router.authorization_started", {
      routerId: working.router_id,
    });
    const planResult = await database().query(
      `SELECT speed_up, speed_down, burst_limit, burst_threshold, burst_time,
              hotspot_profile, validity_days, validity_hours, validity_minutes,
              quota_gb, tenant_id
       FROM service_plans WHERE id = $1 AND plan_type = 'hotspot' AND is_active = true`,
      [working.plan_id],
    );
    const plan = planResult.rows[0];
    if (!plan || plan.tenant_id !== working.tenant_id) {
      throw new Error("The paid hotspot package is no longer available.");
    }
    const validity = require("./validity");
    const minutes = validity.totalMinutes(plan);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 365 * 1440) {
      throw new Error("The selected hotspot package has an invalid validity period.");
    }
    const validityUptime = validity.toUptime(plan);
    const routerManager = require("./routerConnectionManager");
    await ensureUnauthenticatedJump(working.router_id);
    await ensureExpiredClientRules(working.router_id);
    await unblockHotspotClient(working);
    await removeHotspotCookie(working);
    const comment = `paid-hotspot:${working.id}`;
    const existingUsers = await routerManager.print(
      working.router_id,
      "/ip/hotspot/user",
      ".id,name,comment",
    );
    const userExists = existingUsers.some((user) => user.comment === comment);
    if (!userExists) {
      const rateLimit = require("./rateLimit").buildHotspotRateLimit(plan);
      if (!rateLimit) {
        throw new Error("The selected hotspot package has no speed limit configured.");
      }
      const profileName = await require("./hotspotProvisioning").ensureRateLimitProfile(
        working.router_id,
        rateLimit,
        plan.hotspot_profile || "default",
      );
      const params = {
        name: username,
        password,
        "mac-address": working.mac_address,
        "limit-uptime": validityUptime,
        profile: profileName,
        comment,
      };
      if (Number(plan.quota_gb) > 0) {
        params["limit-bytes-total"] = Math.floor(Number(plan.quota_gb) * 1024 ** 3);
      }
      await routerManager.executeCommand(
        working.router_id,
        "/ip/hotspot/user/add",
        params,
      );
    }
    const expiry = new Date(Date.now() + minutes * 60 * 1000);
    const result = await database().query(
      `UPDATE captive_hotspot_sessions
       SET status = 'authorized', expires_at = $2, authorized_at = COALESCE(authorized_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 RETURNING *`,
      [working.id, expiry.toISOString()],
    );
    await recordEvent(working.tenant_id, working.id, "router.authorized", {
      expiresAt: expiry.toISOString(),
      username,
    });
    // Send SMS notification (non-blocking)
    try {
      const notificationService = require("./notificationService");
      const planResult2 = await database().query(
        `SELECT name, price FROM service_plans WHERE id = $1`,
        [working.plan_id],
      );
      const planName = planResult2.rows[0]?.name || "Hotspot";
      const phone = working.phone || "";
      if (phone) {
        notificationService
          .triggerSMS("hotspot_payment_received", {
            customer: { phone },
            planName,
            expiresAt: expiry.toISOString(),
            username,
          })
          .catch(() => {});
      }
    } catch (smsErr) {
      // Non-fatal
    }
    return result.rows[0];
  } catch (error) {
    logger.error("Paid hotspot router authorization failed", {
      sessionId: working.id,
      routerId: working.router_id,
      error: error.message,
    });
    await database().query(
      `UPDATE captive_hotspot_sessions
       SET status = 'authorization_failed', error_code = 'router_connection_failed',
           error_message = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [
        working.id,
        "Payment is confirmed, but the router could not be reached. Retry authorization when it is online.",
      ],
    );
    await recordEvent(working.tenant_id, working.id, "router.authorization_failed", {
      message: error.message.slice(0, 300),
    });
    return findByCheckoutRequestId(working.checkout_request_id);
  }
}

/**
 * DB status is the payment/authorization state. Live presence comes from the
 * router's /ip/hotspot/active table for the matching MAC or generated user.
 */
async function enrichSessionsWithRouterState(sessions) {
  if (!sessions.length) {return sessions;}
  const manager = require("./routerConnectionManager");
  const byRouter = new Map();
  for (const session of sessions) {
    if (!byRouter.has(session.router_id)) {byRouter.set(session.router_id, []);}
    byRouter.get(session.router_id).push(session);
  }
  for (const [routerId, group] of byRouter.entries()) {
    let active = [];
    try {
      active = await manager.print(
        routerId,
        "/ip/hotspot/active",
        ".id,user,address,mac-address,uptime,bytes-in,bytes-out",
      );
    } catch (error) {
      logger.debug("Hotspot active lookup failed", { routerId, error: error.message });
    }
    for (const session of group) {
      session.validity_label = require("./validity").label(session);
      const mac = String(session.mac_address || "").toLowerCase();
      const match = active.find((entry) => {
        const entryMac = String(entry["mac-address"] || "").toLowerCase();
        return (mac && entryMac === mac) ||
          (session.hotspot_username && entry.user === session.hotspot_username);
      });
      session.online = Boolean(match);
      session.active_uptime = match?.uptime || null;
      session.active_address = match?.address || null;
      session.bytes_in = match?.["bytes-in"] || null;
      session.bytes_out = match?.["bytes-out"] || null;
      session.code_type = session.code_source === "voucher" ? "Voucher" : "M-Pesa";
    }
  }
  return sessions;
}

async function listSessions({ tenantId, status = "all", search = "", limit = 25, offset = 0 }) {
  const params = [tenantId];
  const conditions = ["s.tenant_id = $1"];
  if (status !== "all") {
    params.push(status);
    conditions.push(`s.status = $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    const searchParam = `$${params.length}`;
    conditions.push(`(
      s.mac_address ILIKE ${searchParam}
      OR COALESCE(s.client_ip, '') ILIKE ${searchParam}
      OR COALESCE(s.phone, '') ILIKE ${searchParam}
      OR COALESCE(s.mpesa_receipt, '') ILIKE ${searchParam}
      OR p.name ILIKE ${searchParam}
      OR r.name ILIKE ${searchParam}
    )`);
  }

  const where = conditions.join(" AND ");
  const countResult = await database().query(
    `SELECT COUNT(*)::integer AS total
     FROM captive_hotspot_sessions s
    JOIN service_plans p ON p.id = s.plan_id AND p.tenant_id = s.tenant_id
    JOIN mikrotik_connections r ON r.id = s.router_id AND r.tenant_id = s.tenant_id
     WHERE ${where}`,
    params,
  );
  const pageParams = [
    ...params,
    Math.min(Math.max(Number(limit) || 25, 1), 100),
    Math.min(Math.max(Number(offset) || 0, 0), 1000000),
  ];
  const rowsResult = await database().query(
    `SELECT s.id, s.status, s.mac_address, s.client_ip, s.phone,
            RIGHT(s.phone, 4) AS phone_last4,
            s.amount, s.mpesa_receipt, s.provider_response->>'source' AS code_source,
            s.checkout_request_id, s.error_code, s.error_message,
            s.created_at, s.paid_at, s.authorized_at, s.expires_at, s.last_checked_at,
            s.suspended_at, s.suspend_reason, s.renewal_count,
            s.hotspot_username, s.router_id,
            p.name AS plan_name, p.speed_up, p.speed_down, p.validity_days,
            p.validity_hours, p.validity_minutes,
            r.name AS router_name
     FROM captive_hotspot_sessions s
     JOIN service_plans p ON p.id = s.plan_id AND p.tenant_id = s.tenant_id
     JOIN mikrotik_connections r ON r.id = s.router_id AND r.tenant_id = s.tenant_id
     WHERE ${where}
     ORDER BY s.created_at DESC
     LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams,
  );
  const statsResult = await database().query(
    `SELECT
       COUNT(*)::integer AS total_sessions,
       COUNT(*) FILTER (WHERE status IN ('initiating', 'pending'))::integer AS pending_count,
       COUNT(*) FILTER (WHERE status = 'authorized' AND expires_at > CURRENT_TIMESTAMP)::integer AS active_count,
       COUNT(*) FILTER (WHERE status IN ('authorization_failed', 'expiration_cleanup_failed', 'payment_review'))::integer AS attention_count,
       COUNT(*) FILTER (WHERE status = 'suspended')::integer AS suspended_count,
       COUNT(*) FILTER (WHERE status = 'authorized' AND expires_at > CURRENT_TIMESTAMP
         AND expires_at <= CURRENT_TIMESTAMP + INTERVAL '1 hour')::integer AS expiring_soon_count,
       COALESCE(SUM(amount) FILTER (WHERE paid_at IS NOT NULL), 0)::numeric AS paid_total
     FROM captive_hotspot_sessions
     WHERE tenant_id = $1`,
    [tenantId],
  );
  const sessions = await enrichSessionsWithRouterState(rowsResult.rows);
  const stats = statsResult.rows[0] || {
    total_sessions: 0,
    pending_count: 0,
    active_count: 0,
    attention_count: 0,
    suspended_count: 0,
    expiring_soon_count: 0,
    paid_total: 0,
  };
  try {
    const liveRows = await database().query(
      `SELECT id, router_id, mac_address, hotspot_username
       FROM captive_hotspot_sessions
       WHERE tenant_id = $1 AND status = 'authorized' AND expires_at > CURRENT_TIMESTAMP
       LIMIT 500`,
      [tenantId],
    );
    const live = await enrichSessionsWithRouterState(liveRows.rows);
    stats.online_count = live.filter((entry) => entry.online).length;
  } catch (error) {
    stats.online_count = 0;
  }
  return {
    sessions,
    total: Number(countResult.rows[0]?.total || 0),
    stats,
  };
}

async function findSessionForAdminRetry(sessionId, tenantId) {
  const result = await database().query(
    `SELECT *
     FROM captive_hotspot_sessions
     WHERE id = $1 AND tenant_id = $2
     LIMIT 1`,
    [sessionId, tenantId],
  );
  return result.rows[0] || null;
}

async function removeRouterHotspotUser(session) {
  const routerManager = require("./routerConnectionManager");
  const comment = `paid-hotspot:${session.id}`;
  const users = await routerManager.print(
    session.router_id,
    "/ip/hotspot/user",
    ".id,name,comment",
  );
  const user = users.find(
    (entry) => entry.comment === comment ||
      (session.hotspot_username && entry.name === session.hotspot_username),
  );
  if (user) {
    await routerManager.executeCommand(session.router_id, "/ip/hotspot/user/remove", {
      numbers: user[".id"] || user.id,
    });
    return user.name;
  }
  return null;
}

async function kickHotspotClient(session) {
  const routerManager = require("./routerConnectionManager");
  const active = await routerManager
    .print(session.router_id, "/ip/hotspot/active", ".id,user,address,mac-address")
    .catch(() => []);
  const match = active.find((entry) => {
    const mac = String(entry["mac-address"] || "").toLowerCase();
    return (session.hotspot_username && entry.user === session.hotspot_username) ||
      (session.client_ip && entry.address === session.client_ip) ||
      (session.mac_address && mac === session.mac_address.toLowerCase());
  });
  if (match) {
    await routerManager
      .executeCommand(session.router_id, "/ip/hotspot/active/remove", {
        numbers: match[".id"] || match.id,
      })
      .catch(() => {});
    return true;
  }
  return false;
}

/**
 * Established connections are accepted by the router's generic firewall rules
 * before the hotspot jump. Dropping the hotspot user alone therefore does not
 * stop traffic that was already flowing when the voucher expired.
 */
async function clearClientConnections(session) {
  if (!session.client_ip && !session.mac_address) {return 0;}
  const manager = require("./routerConnectionManager");
  const clientIp = session.client_ip;
  const connectionMatches = (entry) => {
    const addresses = [
      entry["src-address"],
      entry["dst-address"],
      entry["reply-src-address"],
      entry["reply-dst-address"],
    ].filter(Boolean);
    return addresses.includes(clientIp);
  };

  let removed = 0;
  // Repeat because removing one connection can expose or refresh others, and
  // RouterOS assigns new .id values as short-lived flows expire. A few rounds
  // is enough to catch the captive-probe flows that survive the first sweep.
  for (let attempt = 0; attempt < 4; attempt++) {
    const connections = await manager
      .print(session.router_id, "/ip/firewall/connection",
        ".id,src-address,dst-address,reply-src-address,reply-dst-address")
      .catch(() => []);
    const ids = connections
      .filter(connectionMatches)
      .map((entry) => entry[".id"] || entry.id)
      .filter(Boolean);
    if (!ids.length) {break;}

    // Remove as one batch when possible. Per-ID cleanup is the fallback for
    // RouterOS versions that reject removal of an already-expired entry in a
    // batch.
    try {
      await manager.executeCommand(session.router_id, "/ip/firewall/connection/remove", {
        numbers: ids.join(","),
      });
      removed += ids.length;
      continue;
    } catch {
      // Fall through to individual removal.
    }
    for (const id of ids) {
      try {
        await manager.executeCommand(session.router_id, "/ip/firewall/connection/remove", {
          numbers: id,
        });
        removed++;
      } catch {
        // The connection already closed; nothing left to clear.
      }
    }
  }
  return removed;
}

async function removeHotspotHost(session) {
  const manager = require("./routerConnectionManager");
  const hosts = await manager
    .print(session.router_id, "/ip/hotspot/host", ".id,mac-address,address")
    .catch(() => []);
  const mac = normalizeMac(session.mac_address);
  const matches = hosts.filter((host) => {
    const hostMac = normalizeMac(host["mac-address"] || host.mac);
    return (mac && hostMac === mac) ||
      (session.client_ip && host.address === session.client_ip);
  });
  let removed = 0;
  for (const host of matches) {
    try {
      await manager.executeCommand(session.router_id, "/ip/hotspot/host/remove", {
        numbers: host[".id"] || host.id,
      });
      removed++;
    } catch {
      // The host entry may already have timed out; nothing left to clear.
    }
  }
  return removed;
}

/**
 * RouterOS cookie login can silently re-authorise an expired client using a
 * cookie issued days earlier. Remove the cookie before kicking the client so
 * the next request lands on the paid portal instead of logging straight back
 * in with the old voucher.
 */
async function removeHotspotCookie(session) {
  const manager = require("./routerConnectionManager");
  const cookies = await manager
    .print(session.router_id, "/ip/hotspot/cookie", ".id,user,mac-address")
    .catch(() => []);
  const mac = normalizeMac(session.mac_address);
  const users = new Set(
    [session.hotspot_username].filter(Boolean),
  );
  if (session.id) {
    users.add(`wifi_${String(session.id).replace(/-/g, "").slice(0, 16)}`);
  }
  const matches = cookies.filter((cookie) => {
    const cookieMac = normalizeMac(cookie["mac-address"]);
    return (mac && cookieMac === mac) || users.has(cookie.user);
  });
  let removed = 0;
  for (const cookie of matches) {
    try {
      await manager.executeCommand(session.router_id, "/ip/hotspot/cookie/remove", {
        numbers: cookie[".id"] || cookie.id,
      });
      removed++;
    } catch {
      // The cookie may already have expired; nothing left to clear.
    }
  }
  return removed;
}

const EXPIRED_HOTSPOT_LIST = "billing-expired-hotspot";
// Android only re-checks a network it already validated when its data-stall
// detector fires (5 consecutive DNS timeouts inside 30s). This list holds
// clients whose DNS is dropped for a short burst at expiry. The RouterOS
// address-list timeout removes the entry again so the captive probe can
// resolve its hostname on the retry and see the portal redirect.
const DNS_STALL_LIST = "billing-dns-stall";
// Long enough for Android's resolver to hit five consecutive timeouts (it
// retries roughly every 1s/2s/4s/8s/16s) and fire the data-stall detector,
// then short enough that the next validation retry resolves and sees the
// portal. Re-bursting only when the client is active avoids pinning DNS off.
const DNS_STALL_TIMEOUT = "45s";
const DNS_STALL_COOLDOWN_MS = 3 * 60 * 1000;
const PORTAL_HOST_LIST = "billing-portal-hosts";
const CAPTIVE_PROBE_COMMENT = "billing-captive-probe";
const HOTSPOT_DNS_COMMENT = "billing-hotspot-unauth-dns";
const PORTAL_UNAUTH_COMMENT = "billing-portal-unauth";
const IS_IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

async function removeAddressListEntries(routerId, list, predicate) {
  const manager = require("./routerConnectionManager");
  const entries = await manager
    .print(routerId, "/ip/firewall/address-list", ".id,address,list,comment")
    .catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (entry.list !== list || !predicate(entry)) {continue;}
    try {
      await manager.executeCommand(routerId, "/ip/firewall/address-list/remove", {
        numbers: entry[".id"] || entry.id,
      });
      removed++;
    } catch {
      // Already removed by another process.
    }
  }
  return removed;
}

async function blockExpiredClient(session) {
  if (!session.client_ip || !IS_IPV4.test(session.client_ip)) {return false;}
  const manager = require("./routerConnectionManager");
  await removeAddressListEntries(
    session.router_id,
    EXPIRED_HOTSPOT_LIST,
    (entry) => entry.address === session.client_ip ||
      entry.comment === `expired-hotspot:${session.id}`,
  );
  await manager.executeCommand(session.router_id, "/ip/firewall/address-list/add", {
    address: session.client_ip,
    list: EXPIRED_HOTSPOT_LIST,
    comment: `expired-hotspot:${session.id}`,
    timeout: "1d",
  });
  // Kick Android into revalidating this network. The entry expires on its own
  // after DNS_STALL_TIMEOUT so DNS (and therefore the captive probe) recovers.
  await removeAddressListEntries(
    session.router_id,
    DNS_STALL_LIST,
    (entry) => entry.address === session.client_ip ||
      entry.comment === `dns-stall:${session.id}`,
  );
  await manager.executeCommand(session.router_id, "/ip/firewall/address-list/add", {
    address: session.client_ip,
    list: DNS_STALL_LIST,
    comment: `dns-stall:${session.id}`,
    timeout: DNS_STALL_TIMEOUT,
  });
  return true;
}

async function unblockHotspotClient(session) {
  if (!session.client_ip && !session.mac_address) {return 0;}
  const expired = await removeAddressListEntries(
    session.router_id,
    EXPIRED_HOTSPOT_LIST,
    (entry) => entry.comment === `expired-hotspot:${session.id}` ||
      (session.client_ip && entry.address === session.client_ip),
  );
  const stalled = session.client_ip
    ? await removeAddressListEntries(
      session.router_id,
      DNS_STALL_LIST,
      (entry) => entry.comment === `dns-stall:${session.id}` ||
        entry.address === session.client_ip,
    )
    : 0;
  return expired + stalled;
}

async function forceClientOffline(session) {
  const steps = [
    ["Cookie cleanup", () => removeHotspotCookie(session)],
    ["Router user removal", () => removeRouterHotspotUser(session)],
    ["Client disconnect", () => kickHotspotClient(session)],
    ["Expired client block", () => blockExpiredClient(session)],
    ["Connection cleanup", () => clearClientConnections(session)],
    ["Hotspot host cleanup", () => removeHotspotHost(session)],
  ];
  const errors = [];
  for (const [label, action] of steps) {
    try { await action(); }
    catch (error) { errors.push(`${label}: ${error.message}`); }
  }
  if (errors.length) {
    throw new Error(errors.join("; ").slice(0, 500));
  }
}

const UNAUTH_JUMP_COMMENTS = [
  { comment: "billing-hotspot-unauth-first", matcher: "from-client,!auth", target: "hs-unauth" },
  { comment: "billing-hotspot-unauth-to-first", matcher: "to-client,!auth", target: "hs-unauth-to" },
];

async function ensureUnauthenticatedJump(routerId) {
  const manager = require("./routerConnectionManager");
  const rules = await manager
    .print(routerId, "/ip/firewall/filter", ".id,chain,action,jump-target,hotspot,comment")
    .catch(() => []);
  // RouterOS creates its own hs-unauth jumps, but they sit below the generic
  // established-connection accept. Without these early rules, reply traffic
  // to an expired client is still accepted from the connection tracker.
  let added = 0;
  for (const ruleSpec of UNAUTH_JUMP_COMMENTS) {
    if (rules.some((rule) => rule.comment === ruleSpec.comment)) {continue;}
    await manager.executeCommand(routerId, "/ip/firewall/filter/add", {
      chain: "forward",
      action: "jump",
      "jump-target": ruleSpec.target,
      hotspot: ruleSpec.matcher,
      "place-before": rules[0]?.[".id"] || rules[0]?.id || "0",
      comment: ruleSpec.comment,
    });
    added++;
  }
  return added;
}

/**
 * A cookie-login profile silently re-authorises expired vouchers without the
 * customer ever seeing the payment portal. Paid hotspot access must always go
 * through the portal, so remove cookie login from the active hotspot profile.
 */
async function disableHotspotCookieLogin(routerId) {
  const manager = require("./routerConnectionManager");
  const servers = await manager
    .print(routerId, "/ip/hotspot", "name,profile,disabled,invalid")
    .catch(() => []);
  const server =
    servers.find((entry) => entry.disabled === "false" && entry.invalid === "false") ||
    servers.find((entry) => entry.invalid === "false");
  if (!server?.profile) {return false;}
  const profiles = await manager
    .print(routerId, "/ip/hotspot/profile", ".id,name,login-by")
    .catch(() => []);
  const profile = profiles.find((entry) => entry.name === server.profile);
  if (!profile) {return false;}
  const methods = String(profile["login-by"] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!methods.includes("cookie")) {return false;}
  const remaining = methods.filter((method) => method !== "cookie");
  await manager.executeCommand(routerId, "/ip/hotspot/profile/set", {
    numbers: profile[".id"] || profile.name,
    "login-by": remaining.length ? remaining.join(",") : "http-pap",
  });
  return true;
}

/**
 * Legacy RouterOS configurations often allow Google/Cloudflare hosts through
 * /ip/hotspot/walled-garden/ip. That creates dynamic hs-unauth return rules,
 * so apps keep working after a voucher expires even though the hotspot user is
 * gone. The billing portal is provisioned in /ip/hotspot/walled-garden, so
 * hostname-based IP garden rules are never needed here.
 */
async function sanitizeHotspotWalledGarden(routerId) {
  const manager = require("./routerConnectionManager");
  const rows = await manager
    .print(routerId, "/ip/hotspot/walled-garden/ip", ".id,dst-host,action,comment")
    .catch(() => []);
  const targets = rows.filter((row) => {
    const action = String(row.action || "accept").toLowerCase();
    return row["dst-host"] && (action === "accept" || action === "allow");
  });
  let removed = 0;
  for (const row of targets) {
    try {
      await manager.executeCommand(routerId, "/ip/hotspot/walled-garden/ip/remove", {
        numbers: row[".id"] || row.id,
      });
      removed++;
    } catch {
      // The rule may have been removed outside the API; ignore it.
    }
  }
  if (removed) {
    await manager.executeCommand(routerId, "/ip/dns/cache/flush", {}).catch(() => {});
  }
  return removed;
}

const EXPIRED_RULE_SPECS = [
  {
    comment: "billing-expired-portal-out",
    params: { chain: "forward", action: "accept", "dst-address-list": PORTAL_HOST_LIST },
  },
  {
    comment: "billing-expired-portal-in",
    params: { chain: "forward", action: "accept", "src-address-list": PORTAL_HOST_LIST },
  },
  {
    comment: "billing-expired-block-out",
    params: { chain: "forward", action: "reject", "src-address-list": EXPIRED_HOTSPOT_LIST },
  },
  {
    comment: "billing-expired-block-in",
    params: { chain: "forward", action: "reject", "dst-address-list": EXPIRED_HOTSPOT_LIST },
  },
  // Android only re-runs captive-portal validation when it notices a network
  // failure, so the client is put in the short-lived DNS stall list at expiry.
  // Dropping DNS makes Android's data-stall detector revalidate; the list entry
  // then expires so the retry's DNS lookup works and the probe sees the portal.
  {
    comment: "billing-expired-dns-input-udp",
    params: {
      chain: "input", action: "drop", protocol: "udp",
      "dst-port": "53,64872", "src-address-list": DNS_STALL_LIST,
    },
  },
  {
    comment: "billing-expired-dns-input-tcp",
    params: {
      chain: "input", action: "drop", protocol: "tcp",
      "dst-port": "53,64872", "src-address-list": DNS_STALL_LIST,
    },
  },
];

const EXPIRED_NAT_RULE_SPECS = [
  {
    comment: "billing-expired-dns-udp",
    params: {
      chain: "dstnat", action: "redirect", protocol: "udp", "dst-port": "53",
      "src-address-list": EXPIRED_HOTSPOT_LIST, "to-ports": "64872",
    },
  },
  {
    comment: "billing-expired-dns-tcp",
    params: {
      chain: "dstnat", action: "redirect", protocol: "tcp", "dst-port": "53",
      "src-address-list": EXPIRED_HOTSPOT_LIST, "to-ports": "64872",
    },
  },
  {
    comment: "billing-expired-http-redirect",
    params: {
      chain: "dstnat", action: "redirect", protocol: "tcp", "dst-port": "80",
      "src-address-list": EXPIRED_HOTSPOT_LIST,
      "dst-address-list": `!${PORTAL_HOST_LIST}`, "to-ports": "64874",
    },
  },
  {
    comment: "billing-expired-https-redirect",
    params: {
      chain: "dstnat", action: "redirect", protocol: "tcp", "dst-port": "443",
      "src-address-list": EXPIRED_HOTSPOT_LIST,
      "dst-address-list": `!${PORTAL_HOST_LIST}`, "to-ports": "64875",
    },
  },
];

async function resolvePortalAddresses(routerId) {
  const manager = require("./routerConnectionManager");
  const addresses = new Set();
  const resolved = await resolveHotspotGateway(routerId).catch(() => null);
  if (resolved?.gateway) {addresses.add(resolved.gateway);}
  const rules = await manager
    .print(routerId, "/ip/firewall/filter", ".id,chain,action,src-address,dst-address,comment")
    .catch(() => []);
  for (const rule of rules) {
    if (!/billing server|portal/i.test(String(rule.comment || ""))) {continue;}
    for (const address of [rule["dst-address"], rule["src-address"]]) {
      if (IS_IPV4.test(String(address || ""))) {addresses.add(address);}
    }
  }
  const garden = await manager
    .print(routerId, "/ip/hotspot/walled-garden", "dst-host,comment")
    .catch(() => []);
  for (const row of garden) {
    if (!/portal|billing/i.test(String(row.comment || ""))) {continue;}
    if (IS_IPV4.test(String(row["dst-host"] || ""))) {addresses.add(row["dst-host"]);}
  }
  for (const key of ["VITE_PUBLIC_APP_URL", "VITE_API_URL", "APP_URL"]) {
    try {
      const url = new URL(process.env[key] || "");
      if (IS_IPV4.test(url.hostname)) {addresses.add(url.hostname);}
    } catch {
      // Unset or invalid URL; the router rules above are enough.
    }
  }
  if (!addresses.size) {addresses.add("192.168.100.8");}
  return [...addresses];
}

/**
 * Unauthenticated clients must be able to query RouterOS DNS on 64872. Legacy
 * scripts left DROP rules in pre-hs-input, which silently swallowed the
 * captive-portal probes and produced "connected, no internet" with no banner.
 */
async function ensureHotspotDnsAccess(routerId) {
  const manager = require("./routerConnectionManager");
  const fields = ".id,chain,action,protocol,dst-port,hotspot,comment";
  const rules = await manager
    .print(routerId, "/ip/firewall/filter", fields)
    .catch(() => []);
  const owned = rules.filter((rule) => String(rule.comment || "") === HOTSPOT_DNS_COMMENT);
  const validProtocols = owned
    .filter((rule) => rule.action === "return" && String(rule["dst-port"]) === "64872" &&
      String(rule.hotspot || "") === "!auth")
    .map((rule) => String(rule.protocol || "").toLowerCase());
  const valid = owned.length === 2 && validProtocols.length === 2 &&
    ["udp", "tcp"].every((protocol) => validProtocols.includes(protocol));
  if (valid) {return false;}

  for (const rule of owned) {
    await manager.executeCommand(routerId, "/ip/firewall/filter/remove", {
      numbers: rule[".id"] || rule.id,
    }).catch(() => {});
  }
  const after = await manager
    .print(routerId, "/ip/firewall/filter", fields)
    .catch(() => []);
  const anchor = after.find((rule) => rule.chain === "pre-hs-input");
  for (const protocol of ["udp", "tcp"]) {
    const params = {
      chain: "pre-hs-input",
      action: "return",
      protocol,
      "dst-port": "64872",
      hotspot: "!auth",
      comment: HOTSPOT_DNS_COMMENT,
    };
    if (anchor) {params["place-before"] = anchor[".id"] || anchor.id;}
    await manager.executeCommand(routerId, "/ip/firewall/filter/add", params).catch(() => {});
  }
  return true;
}

/**
 * Do not pin probe hostnames to the hotspot address. RouterOS treats that as
 * local-dst and serves port 64873, bypassing the hotspot portal on 64874.
 * Probes must resolve normally so the unauthenticated HTTP redirect fires.
 */
async function removeCaptivePortalProbeOverrides(routerId) {
  const manager = require("./routerConnectionManager");
  const entries = await manager
    .print(routerId, "/ip/dns/static", ".id,name,comment")
    .catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!String(entry.comment || "").startsWith(`${CAPTIVE_PROBE_COMMENT}:`)) {continue;}
    await manager.executeCommand(routerId, "/ip/dns/static/remove", {
      numbers: entry[".id"] || entry.id,
    }).catch(() => {});
    removed++;
  }
  if (removed) {
    await manager.executeCommand(routerId, "/ip/dns/cache/flush", {}).catch(() => {});
  }
  return removed;
}

async function ensureCaptivePortalDetection(routerId) {
  await ensureHotspotDnsAccess(routerId);
  await removeCaptivePortalProbeOverrides(routerId);
}

/**
 * Force expired clients' DNS and web probes through the hotspot portal. These
 * rules are scoped to the expired address-list and placed before RouterOS's
 * own hotspot NAT chain, so a stale auth state cannot hide the sign-in page.
 */
async function ensureExpiredClientRedirects(routerId) {
  const manager = require("./routerConnectionManager");
  const fields =
    ".id,chain,action,protocol,dst-port,src-address-list,dst-address-list,to-ports,comment";
  const ownedComments = new Set(EXPIRED_NAT_RULE_SPECS.map((spec) => spec.comment));
  let rules = await manager
    .print(routerId, "/ip/firewall/nat", fields)
    .catch(() => []);
  const current = rules.filter((rule) => ownedComments.has(rule.comment));
  const matches = current.length === EXPIRED_NAT_RULE_SPECS.length &&
    EXPIRED_NAT_RULE_SPECS.every((spec) => {
      const row = current.find((rule) => rule.comment === spec.comment);
      if (!row) {return false;}
      return Object.entries(spec.params).every(
        ([key, value]) => String(row[key] ?? "") === String(value),
      );
    });
  if (matches) {return false;}

  for (const rule of current) {
    await manager.executeCommand(routerId, "/ip/firewall/nat/remove", {
      numbers: rule[".id"] || rule.id,
    }).catch(() => {});
  }
  rules = await manager
    .print(routerId, "/ip/firewall/nat", fields)
    .catch(() => []);
  const anchor = rules.find(
    (rule) => rule.chain === "dstnat" && !ownedComments.has(rule.comment),
  );
  for (const spec of EXPIRED_NAT_RULE_SPECS) {
    const params = { ...spec.params, comment: spec.comment };
    if (anchor) {params["place-before"] = anchor[".id"] || anchor.id;}
    await manager.executeCommand(routerId, "/ip/firewall/nat/add", params);
  }
  return true;
}

/**
 * The forward-chain portal allow is not enough: RouterOS rejects redirected
 * portal traffic inside hs-unauth/hs-unauth-to before it reaches that allow.
 * Return rules for every portal address must sit ahead of those rejects.
 */
async function ensurePortalUnauthAccess(routerId, addresses) {
  const manager = require("./routerConnectionManager");
  const fields = ".id,chain,action,dst-address,src-address,comment";
  const prefix = `${PORTAL_UNAUTH_COMMENT}:`;
  const specs = [];
  for (const address of addresses) {
    specs.push({
      chain: "hs-unauth", action: "return", "dst-address": address,
      comment: `${prefix}hs-unauth:${address}`,
    });
    specs.push({
      chain: "hs-unauth-to", action: "return", "src-address": address,
      comment: `${prefix}hs-unauth-to:${address}`,
    });
  }
  let rules = await manager
    .print(routerId, "/ip/firewall/filter", fields)
    .catch(() => []);
  const expected = new Set(specs.map((spec) => spec.comment));
  let changed = false;
  for (const rule of rules) {
    const comment = String(rule.comment || "");
    if (!comment.startsWith(prefix) || expected.has(comment)) {continue;}
    await manager.executeCommand(routerId, "/ip/firewall/filter/remove", {
      numbers: rule[".id"] || rule.id,
    }).catch(() => {});
    changed = true;
  }
  rules = await manager
    .print(routerId, "/ip/firewall/filter", fields)
    .catch(() => []);
  for (const spec of specs) {
    const exists = rules.some((rule) => rule.comment === spec.comment);
    if (exists) {continue;}
    const params = { ...spec };
    const anchor = rules.find(
      (rule) => rule.chain === spec.chain && rule.action === "reject",
    );
    if (anchor) {params["place-before"] = anchor[".id"] || anchor.id;}
    await manager.executeCommand(routerId, "/ip/firewall/filter/add", params);
    changed = true;
    rules = [...rules, spec];
  }
  return changed;
}

async function ensureExpiredClientRules(routerId) {
  const manager = require("./routerConnectionManager");
  const addresses = await resolvePortalAddresses(routerId);
  try { await ensureCaptivePortalDetection(routerId); }
  catch (error) {
    logger.warn("Could not prepare captive portal detection", {
      routerId,
      error: error.message,
    });
  }
  await removeAddressListEntries(
    routerId,
    PORTAL_HOST_LIST,
    (entry) => String(entry.comment || "").startsWith("billing-portal-host"),
  );
  for (const address of addresses) {
    await manager.executeCommand(routerId, "/ip/firewall/address-list/add", {
      address,
      list: PORTAL_HOST_LIST,
      comment: `billing-portal-host:${address}`,
    }).catch(() => {});
  }
  try { await ensureExpiredClientRedirects(routerId); }
  catch (error) {
    logger.warn("Could not install expired client portal redirects", {
      routerId,
      error: error.message,
    });
  }
  try { await ensurePortalUnauthAccess(routerId, addresses); }
  catch (error) {
    logger.warn("Could not allow portal traffic in hotspot unauth chains", {
      routerId,
      error: error.message,
    });
  }

  const ownedComments = new Set(EXPIRED_RULE_SPECS.map((spec) => spec.comment));
  const jumpComments = new Set(UNAUTH_JUMP_COMMENTS.map((spec) => spec.comment));
  const expected = EXPIRED_RULE_SPECS.map((spec) => spec.comment);
  const ruleFields =
    ".id,chain,action,protocol,dst-port,src-address-list,dst-address-list,comment";
  let rules = await manager
    .print(routerId, "/ip/firewall/filter", ruleFields)
    .catch(() => []);
  const currentRows = rules.filter((rule) => ownedComments.has(rule.comment));
  const current = currentRows.map((rule) => rule.comment);
  // The DNS-stall rules changed the address-list they match, so recreate the
  // owned rules whenever a live rule no longer carries the expected params.
  const paramsMatch = EXPIRED_RULE_SPECS.every((spec) => {
    const row = currentRows.find((rule) => rule.comment === spec.comment);
    if (!row) {return false;}
    return Object.entries(spec.params).every(
      ([key, value]) => String(row[key] ?? "") === String(value),
    );
  });
  const jumpIndexes = rules
    .map((rule, index) => jumpComments.has(rule.comment) ? index : -1)
    .filter((index) => index >= 0);
  const expiredIndexes = rules
    .map((rule, index) => ownedComments.has(rule.comment) ? index : -1)
    .filter((index) => index >= 0);
  const jumpsFirst = jumpIndexes.length === jumpComments.size &&
    expiredIndexes.length === expected.length &&
    Math.max(...jumpIndexes) < Math.min(...expiredIndexes);
  const ordered = jumpsFirst && current.length === expected.length && paramsMatch &&
    expected.every((comment, index) => current[index] === comment);
  if (ordered) {return false;}

  for (const rule of rules) {
    if (!ownedComments.has(rule.comment)) {continue;}
    await manager.executeCommand(routerId, "/ip/firewall/filter/remove", {
      numbers: rule[".id"] || rule.id,
    }).catch(() => {});
  }
  rules = await manager
    .print(routerId, "/ip/firewall/filter", ".id,chain,action,comment")
    .catch(() => []);
  // Keep the hotspot jumps first so HTTP/DNS can still be redirected to the
  // portal, then place the expired-client rules before the generic accepts.
  const anchorRule = rules.find(
    (rule) => !ownedComments.has(rule.comment) && !jumpComments.has(rule.comment),
  );
  const anchor = anchorRule?.[".id"] || anchorRule?.id || rules[0]?.[".id"] || rules[0]?.id;
  for (const spec of EXPIRED_RULE_SPECS) {
    const params = { ...spec.params };
    if (anchor) {params["place-before"] = anchor;}
    await manager.executeCommand(routerId, "/ip/firewall/filter/add", {
      ...params,
      comment: spec.comment,
    });
  }
  return true;
}

/**
 * Advertise the local RFC 8910 Captive Portal API through DHCP option 114.
 * Newer Android/iOS builds trust this explicit signal more than the legacy
 * generate_204 probe, which can be swallowed by HTTPS interception.
 */
const CAPPORT_OPTION_NAME = "GIRAFFE-CAPPORT";
const CAPPORT_OPTION_SET = "GIRAFFE-BILLING-CAPPORT";

function capportApiUrl() {
  const configured = String(process.env.CAPPORT_URL || "").trim();
  if (configured) {
    return configured;
  }
  // Derive from the configured public portal/domain instead of a hardcoded IP,
  // which goes stale whenever the app moves host or domain.
  const portal = String(process.env.CAPPORT_PORTAL_URL || "").trim();
  if (portal) {
    try {
      const url = new URL(portal);
      url.pathname = "/capport";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/$/, "");
    } catch {
      // fall through
    }
  }
  const appUrl = String(
    process.env.APP_URL || process.env.PUBLIC_APP_URL || "",
  ).trim();
  if (appUrl) {
    return `${appUrl.replace(/\/$/, "")}/capport`;
  }
  return "http://192.168.100.19:5080/capport";
}

async function ensureCaptivePortalApi(routerId) {
  const manager = require("./routerConnectionManager");
  const servers = await manager
    .print(routerId, "/ip/dhcp-server", ".id,name,interface,dhcp-option-set,disabled,invalid")
    .catch(() => []);
  const server = servers.find((entry) =>
    entry.interface === "billing-bridge" && entry.disabled === "false" && entry.invalid === "false",
  ) || servers.find((entry) => /billing/i.test(String(entry.name || "")));
  if (!server) {return false;}

  const url = capportApiUrl();
  const quotedValue = `'${url}'`;
  const options = await manager
    .print(routerId, "/ip/dhcp-server/option", ".id,name,code,value")
    .catch(() => []);
  const existingOption = options.find((entry) => entry.name === CAPPORT_OPTION_NAME);
  if (!existingOption) {
    await manager.executeCommand(routerId, "/ip/dhcp-server/option/add", {
      name: CAPPORT_OPTION_NAME,
      code: "114",
      value: quotedValue,
    });
  } else if (
    String(existingOption.code) !== "114" ||
    !String(existingOption.value || "").includes(url)
  ) {
    await manager.executeCommand(routerId, "/ip/dhcp-server/option/set", {
      numbers: existingOption[".id"] || existingOption.name,
      code: "114",
      value: quotedValue,
    });
  }

  const sets = await manager
    .print(routerId, "/ip/dhcp-server/option/sets")
    .catch(() => []);
  const inherited = sets.find((entry) => entry.name === server["dhcp-option-set"])?.options || "";
  const names = String(inherited)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!names.includes(CAPPORT_OPTION_NAME)) {names.push(CAPPORT_OPTION_NAME);}
  const optionsValue = names.join(",");

  const existingSet = sets.find((entry) => entry.name === CAPPORT_OPTION_SET);
  if (!existingSet) {
    await manager.executeCommand(routerId, "/ip/dhcp-server/option/sets/add", {
      name: CAPPORT_OPTION_SET,
      options: optionsValue,
    });
  } else if (String(existingSet.options || "") !== optionsValue) {
    await manager.executeCommand(routerId, "/ip/dhcp-server/option/sets/set", {
      numbers: existingSet[".id"] || existingSet.name,
      options: optionsValue,
    });
  }

  if (server["dhcp-option-set"] !== CAPPORT_OPTION_SET) {
    await manager.executeCommand(routerId, "/ip/dhcp-server/set", {
      numbers: server[".id"] || server.name,
      "dhcp-option-set": CAPPORT_OPTION_SET,
    });
  }
  return true;
}

async function ensureHotspotEnforcement() {
  const rows = await database().query(
    "SELECT id FROM mikrotik_connections WHERE is_online = true",
  ).catch(() => ({ rows: [] }));
  for (const row of rows.rows) {
    try { await ensureUnauthenticatedJump(row.id); }
    catch (error) {
      logger.warn("Could not install hotspot unauthenticated firewall jump", {
        routerId: row.id,
        error: error.message,
      });
    }
    try { await disableHotspotCookieLogin(row.id); }
    catch (error) {
      logger.warn("Could not disable hotspot cookie login", {
        routerId: row.id,
        error: error.message,
      });
    }
    try { await ensureExpiredClientRules(row.id); }
    catch (error) {
      logger.warn("Could not install expired hotspot firewall rules", {
        routerId: row.id,
        error: error.message,
      });
    }
    try { await sanitizeHotspotWalledGarden(row.id); }
    catch (error) {
      logger.warn("Could not clean hotspot walled garden", {
        routerId: row.id,
        error: error.message,
      });
    }
    try { await ensureCaptivePortalApi(row.id); }
    catch (error) {
      logger.warn("Could not advertise the captive portal API", {
        routerId: row.id,
        error: error.message,
      });
    }
  }
}

async function suspendHotspotSession(sessionId, tenantId, reason = "") {
  const session = await findSessionForAdminRetry(sessionId, tenantId);
  if (!session) {
    throw Object.assign(new Error("The hotspot session was not found."), { statusCode: 404 });
  }
  if (!["authorized", "provisioning", "payment_confirmed", "authorization_failed"].includes(session.status)) {
    throw Object.assign(
      new Error("Only active or provisioned sessions can be suspended."),
      { statusCode: 409 },
    );
  }
  const errors = await forceClientOffline(session).then(() => []).catch((error) => [error.message]);

  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'suspended', suspended_at = CURRENT_TIMESTAMP,
         suspend_reason = $3,
         error_code = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND tenant_id = $2 RETURNING *`,
    [sessionId, tenantId, String(reason || "").trim().slice(0, 200) || null],
  );
  await recordEvent(session.tenant_id, sessionId, "admin.suspended", {
    routerId: session.router_id,
    mac: session.mac_address,
    reason: String(reason || "").trim().slice(0, 200),
    errors,
  });
  return result.rows[0];
}

async function renewHotspotSession(sessionId, tenantId) {
  const session = await findSessionForAdminRetry(sessionId, tenantId);
  if (!session) {
    throw Object.assign(new Error("The hotspot session was not found."), { statusCode: 404 });
  }
  if (!["authorized", "suspended", "expired", "expiration_cleanup_failed"].includes(session.status)) {
    throw Object.assign(
      new Error("Only authorized, suspended or expired sessions can be renewed."),
      { statusCode: 409 },
    );
  }
  const planResult = await database().query(
    `SELECT * FROM service_plans
     WHERE id = $1 AND tenant_id = $2 AND plan_type = 'hotspot' AND is_active = true`,
    [session.plan_id, tenantId],
  );
  const plan = planResult.rows[0];
  if (!plan) {
    throw Object.assign(new Error("The package for this session is no longer available."), { statusCode: 404 });
  }
  const validity = require("./validity");
  const minutes = validity.totalMinutes(plan);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 365 * 1440) {
    throw Object.assign(new Error("The package has an invalid validity period."), { statusCode: 400 });
  }
  const validityUptime = validity.toUptime(plan);

  const username = session.hotspot_username || `wifi_${session.id.replace(/-/g, "").slice(0, 16)}`;
  const password = session.hotspot_password_encrypted
    ? decrypt(session.hotspot_password_encrypted)
    : crypto.randomBytes(18).toString("base64url");
  const encryptedPassword = encrypt(password);

  const routerManager = require("./routerConnectionManager");
  await ensureUnauthenticatedJump(session.router_id);
  await ensureExpiredClientRules(session.router_id);
  await unblockHotspotClient(session);
  await removeHotspotCookie(session);
  await removeRouterHotspotUser(session);
  const rateLimit = require("./rateLimit").buildHotspotRateLimit(plan);
  if (!rateLimit) {
    throw Object.assign(new Error("The package has no speed limit configured."), { statusCode: 400 });
  }
  const profileName = await require("./hotspotProvisioning").ensureRateLimitProfile(
    session.router_id,
    rateLimit,
    plan.hotspot_profile || "default",
  );
  const params = {
    name: username,
    password,
    "mac-address": session.mac_address,
    "limit-uptime": validityUptime,
    profile: profileName,
    comment: `paid-hotspot:${session.id}`,
  };
  if (Number(plan.quota_gb) > 0) {
    params["limit-bytes-total"] = Math.floor(Number(plan.quota_gb) * 1024 ** 3);
  }
  await routerManager.executeCommand(session.router_id, "/ip/hotspot/user/add", params);
  // Drop any stale active session so the client re-authenticates with the
  // renewed user and picks up the new validity/speed immediately.
  await kickHotspotClient(session);

  const expiry = new Date(Date.now() + minutes * 60 * 1000);
  const result = await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'authorized', suspended_at = NULL, suspend_reason = NULL, expires_at = $3,
         authorized_at = COALESCE(authorized_at, CURRENT_TIMESTAMP),
         renewal_count = COALESCE(renewal_count, 0) + 1,
         hotspot_username = $4, hotspot_password_encrypted = $5,
         error_code = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND tenant_id = $2 RETURNING *`,
    [sessionId, tenantId, expiry.toISOString(), username, encryptedPassword],
  );
  await recordEvent(tenantId, sessionId, "admin.renewed", {
    expiresAt: expiry.toISOString(),
    validityMinutes: minutes,
    uptime: validityUptime,
    username,
  });
  return result.rows[0];
}

async function deleteHotspotSession(sessionId, tenantId) {
  const session = await findSessionForAdminRetry(sessionId, tenantId);
  if (!session) {
    throw Object.assign(new Error("The hotspot session was not found."), { statusCode: 404 });
  }
  const errors = await forceClientOffline(session).then(() => []).catch((error) => [error.message]);
  await database().query(
    "DELETE FROM captive_hotspot_events WHERE session_id = $1 AND tenant_id = $2",
    [sessionId, tenantId],
  );
  await database().query(
    "DELETE FROM captive_hotspot_sessions WHERE id = $1 AND tenant_id = $2",
    [sessionId, tenantId],
  );
  return { success: true, errors };
}

async function bulkSessionAction(ids, tenantId, action, reason = "") {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw Object.assign(new Error("Select at least one session."), { statusCode: 400 });
  }
  const unique = [...new Set(ids.filter((id) => UUID_PATTERN.test(String(id))))].slice(0, 100);
  if (unique.length === 0) {
    throw Object.assign(new Error("No valid sessions were selected."), { statusCode: 400 });
  }
  const results = [];
  for (const id of unique) {
    try {
      let result;
      if (action === "suspend") {result = await suspendHotspotSession(id, tenantId, reason);}
      else if (action === "renew") {result = await renewHotspotSession(id, tenantId);}
      else if (action === "delete") {result = await deleteHotspotSession(id, tenantId);}
      else {
        throw Object.assign(new Error("Unknown bulk action."), { statusCode: 400 });
      }
      results.push({ id, success: true, status: result.status || "deleted" });
    } catch (error) {
      results.push({ id, success: false, error: error.message });
    }
  }
  return {
    total: results.length,
    succeeded: results.filter((entry) => entry.success).length,
    failed: results.filter((entry) => !entry.success).length,
    results,
  };
}

/**
 * Re-apply a saved hotspot plan's speed/quota to every currently authorized
 * hotspot user on that plan, and kick their live session so the new rate takes
 * effect immediately. Called when a plan is edited from the admin UI.
 */
async function isMacOnline(routerId, macAddress) {
  const manager = require("./routerConnectionManager");
  const active = await manager
    .print(routerId, "/ip/hotspot/active", ".id,user,address,mac-address")
    .catch(() => []);
  const mac = String(macAddress || "").toLowerCase();
  return active.some(
    (entry) => String(entry["mac-address"] || "").toLowerCase() === mac,
  );
}

async function syncActiveSessionsToPlan(planId) {
  const result = { total: 0, synced: 0, failed: 0, kicked: 0, errors: [] };
  const db = database();
  const planResult = await db.query(
    `SELECT * FROM service_plans
     WHERE id = $1 AND plan_type = 'hotspot' AND is_active = true`,
    [planId],
  );
  const plan = planResult.rows[0];
  if (!plan) {return result;}

  const sessions = await db.query(
    `SELECT * FROM captive_hotspot_sessions
     WHERE plan_id = $1 AND status = 'authorized' AND expires_at > CURRENT_TIMESTAMP`,
    [planId],
  );
  result.total = sessions.rows.length;
  if (!result.total) {return result;}

  const rateLimit = require("./rateLimit").buildHotspotRateLimit(plan);
  if (!rateLimit) {
    result.failed = result.total;
    result.errors.push("The plan has no valid speed limit.");
    return result;
  }

  const manager = require("./routerConnectionManager");
  for (const session of sessions.rows) {
    try {
      const profileName = await require("./hotspotProvisioning").ensureRateLimitProfile(
        session.router_id,
        rateLimit,
        plan.hotspot_profile || "default",
      );
      const users = await manager.print(session.router_id, "/ip/hotspot/user", ".id,name,comment");
      const user = users.find((entry) => entry.comment === `paid-hotspot:${session.id}`);
      if (!user) {
        result.failed += 1;
        result.errors.push({ mac: session.mac_address, error: "Router hotspot user not found" });
        continue;
      }
      const params = { numbers: user[".id"] || user.id, profile: profileName };
      if (Number(plan.quota_gb) > 0) {
        params["limit-bytes-total"] = String(Math.floor(Number(plan.quota_gb) * 1024 ** 3));
      }
      await manager.executeCommand(session.router_id, "/ip/hotspot/user/set", params);

      const kicked = await kickHotspotClient(session);
      if (kicked) {result.kicked += 1;}
      result.synced += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push({ mac: session.mac_address, error: error.message });
    }
  }
  return result;
}

async function findExpiringSessions(tenantId, withinMinutes = 60) {
  const result = await database().query(
    `SELECT s.id, s.mac_address, s.phone, s.amount, s.expires_at,
            p.name AS plan_name, r.name AS router_name
     FROM captive_hotspot_sessions s
     JOIN service_plans p ON p.id = s.plan_id AND p.tenant_id = s.tenant_id
     JOIN mikrotik_connections r ON r.id = s.router_id AND r.tenant_id = s.tenant_id
     WHERE s.tenant_id = $1 AND s.status = 'authorized'
       AND s.expires_at > CURRENT_TIMESTAMP
       AND s.expires_at <= CURRENT_TIMESTAMP + ($2::integer * INTERVAL '1 minute')
       AND NOT EXISTS (
         SELECT 1 FROM captive_hotspot_events e
         WHERE e.session_id = s.id AND e.event_type = 'expiry.warning'
       )
     ORDER BY s.expires_at ASC`,
    [tenantId, Math.min(Math.max(Number(withinMinutes) || 60, 1), 1440)],
  );
  return result.rows;
}

async function listEvents(tenantId, limit = 100, sessionId = null) {
  const result = await database().query(
    `SELECT session_id, event_type, details, created_at
     FROM captive_hotspot_events
     WHERE tenant_id = $1 AND ($2::uuid IS NULL OR session_id = $2)
     ORDER BY created_at DESC
     LIMIT $3`,
    [tenantId, sessionId, Math.min(Math.max(Number(limit) || 100, 1), 500)],
  );
  return result.rows;
}

/**
 * Redeem an M-Pesa confirmation code (receipt) that the client received by SMS.
 * The Daraja callback normally confirms payments automatically; this path lets a
 * customer finish manually when the callback or auto-detection did not complete.
 */
async function redeemMpesaCode({ routerId, macAddress, code, phone = "" }) {
  const receipt = String(code || "").replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-Z0-9]{6,30}$/.test(receipt)) {
    throw Object.assign(new Error("Enter a valid M-Pesa confirmation code."), {
      statusCode: 400,
    });
  }

  // A client-supplied code is only a claim. It is accepted only when it matches
  // a receipt that this server already recorded for this exact device/router.
  // The optional phone number is an additional check, never an alternative path.
  const params = [routerId, macAddress, receipt];
  let phoneClause = "";
  const normalizedPhone = String(phone || "").replace(/\D/g, "");
  if (normalizedPhone.length >= 9) {
    params.push(`%${normalizedPhone.slice(-9)}`);
    phoneClause = ` AND (phone LIKE $${params.length} OR phone IS NULL)`;
  }

  const result = await database().query(
    `SELECT * FROM captive_hotspot_sessions
     WHERE router_id = $1 AND mac_address = $2
       AND upper(replace(coalesce(mpesa_receipt, ''), ' ', '')) = $3
       AND status IN ('pending', 'initiating', 'payment_confirmed', 'authorization_failed')
       ${phoneClause}
     ORDER BY created_at DESC LIMIT 1`,
    params,
  );
  const session = result.rows[0];
  if (!session) {
    throw Object.assign(
      new Error("That code was not found for this device. Check the code and try again."),
      { statusCode: 404 },
    );
  }

  if (["pending", "initiating"].includes(session.status)) {
    const confirmed = await database().query(
      `UPDATE captive_hotspot_sessions
       SET status = 'payment_confirmed', paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP),
           error_code = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status IN ('pending', 'initiating', 'failed') RETURNING *`,
      [session.id],
    );
    if (confirmed.rows[0]) {
      await recordEvent(confirmed.rows[0].tenant_id, confirmed.rows[0].id, "payment.confirmed", {
        amount: Number(confirmed.rows[0].amount),
        receipt,
        source: "client_code",
      });
    }
  }

  return authorizePaidSession(
    await findByCheckoutRequestId(session.checkout_request_id) || session,
  );
}

/**
 * Redeem a code-only voucher. The code is claimed atomically for this device,
 * then the same authorization path as a paid package provisions the RouterOS
 * hotspot user with the voucher plan's speed and validity.
 */
async function redeemVoucherCode({
  routerId,
  macAddress,
  code,
  clientIp = "",
  gatewayIp,
  linkLoginOnly,
  originalUrl = "",
}) {
  const normalized = String(code || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!/^[A-Z0-9-]{4,64}$/.test(normalized)) {
    throw Object.assign(new Error("Enter a valid voucher code."), {
      statusCode: 400,
    });
  }

  const db = database();
  const found = await db.query(
    `SELECT * FROM hotspot_vouchers
     WHERE upper(replace(coalesce(code, ''), ' ', '')) = $1
       AND coalesce(status, 'unused') = 'unused'
       AND (connection_id = $2 OR connection_id IS NULL)
     ORDER BY created_at DESC LIMIT 1`,
    [normalized, routerId],
  );
  const voucher = found.rows[0];
  if (!voucher) {
    throw Object.assign(
      new Error("That voucher code is invalid, already used, or not for this network."),
      { statusCode: 404 },
    );
  }
  if (!voucher.plan_id) {
    throw Object.assign(new Error("This voucher is not linked to a package."), {
      statusCode: 400,
    });
  }

  const planResult = await db.query(
    `SELECT s.* FROM service_plans s
     JOIN mikrotik_connections c ON c.id = $2
     WHERE s.id = $1 AND s.plan_type = 'hotspot' AND s.is_active = true
       AND s.tenant_id = c.tenant_id`,
    [voucher.plan_id, routerId],
  );
  const plan = planResult.rows[0];
  if (!plan) {
    throw Object.assign(new Error("The package for this voucher is no longer available."), {
      statusCode: 404,
    });
  }

  // Always use the router's own hotspot address and login URL. The captive
  // browser often supplies $(link-login-only) with a different hostname
  // (e.g. hot.spot) or port, which must not be trusted for the auto-connect
  // form action.
  const resolved = await resolveHotspotGateway(routerId);
  const gateway = parsePrivateIpv4(gatewayIp) || resolved.gateway;
  const loginUrl = resolved.loginUrl;
  const original = safeOriginalUrl(originalUrl);

  const claimed = await db.query(
    `UPDATE hotspot_vouchers
     SET status = 'redeemed', redeemed_at = CURRENT_TIMESTAMP, redeemed_mac = $1
     WHERE id = $2 AND coalesce(status, 'unused') = 'unused' RETURNING *`,
    [macAddress, voucher.id],
  );
  if (!claimed.rows[0]) {
    throw Object.assign(new Error("That voucher code was just used. Try another code."), {
      statusCode: 409,
    });
  }

  // Auto-renew: if this device already has a paid session that was suspended
  // or has expired, extending it avoids duplicate users on the router.
  const existing = await db.query(
    `SELECT * FROM captive_hotspot_sessions
     WHERE router_id = $1 AND mac_address = $2 AND tenant_id = $3
       AND status IN ('authorized', 'suspended', 'expired', 'expiration_cleanup_failed')
     ORDER BY created_at DESC LIMIT 1`,
    [routerId, macAddress, plan.tenant_id],
  );
  if (existing.rows[0]) {
    const renewed = await renewHotspotSession(existing.rows[0].id, plan.tenant_id);
    await recordEvent(plan.tenant_id, renewed.id, "payment.renewed_via_voucher", {
      receipt: voucher.code,
      voucherId: voucher.id,
    });
    return renewed;
  }

  const session = await createPendingSession({
    router: { id: routerId, tenant_id: plan.tenant_id },
    plan,
    macAddress,
    clientIp,
    gateway,
    originalUrl: original,
    loginUrl,
    phone: "voucher",
  });
  await db.query(
    `UPDATE captive_hotspot_sessions
     SET status = 'payment_confirmed', mpesa_receipt = $1, paid_at = CURRENT_TIMESTAMP,
         provider_response = $2::jsonb, error_code = NULL, error_message = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $3`,
    [
      voucher.code,
      JSON.stringify({ source: "voucher", voucherId: voucher.id }),
      session.id,
    ],
  );
  await recordEvent(plan.tenant_id, session.id, "payment.confirmed", {
    amount: Number(plan.price || 0),
    receipt: voucher.code,
    source: "voucher",
  });

  const current = await findByToken(session.token, { routerId, macAddress });
  return authorizePaidSession(current);
}

async function publicSession(session) {
  if (!session) {
    return null;
  }
  const result = {
    status: session.status,
    error: session.error_message || null,
    amount: Number(session.amount),
    planName: session.plan_name,
  };
  if (session.status === "authorized" && session.expires_at > new Date()) {
    result.expiresAt = session.expires_at;
    result.username = session.hotspot_username;
    result.password = decrypt(session.hotspot_password_encrypted);
    result.gatewayIp = session.gateway_ip;
    result.linkLoginOnly = session.link_login_only;
    result.originalUrl = session.original_url;
  }
  return result;
}

async function expireHotspotSessions() {
  const result = await database().query(
    `WITH expired AS (
       UPDATE captive_hotspot_sessions
       SET status = 'expiration_pending', updated_at = CURRENT_TIMESTAMP
       WHERE status = 'authorized' AND expires_at <= CURRENT_TIMESTAMP
       RETURNING *
     ), retrying AS (
       UPDATE captive_hotspot_sessions
       SET status = 'expiration_pending', updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('expiration_cleanup_failed', 'expiration_pending')
         AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'
       RETURNING *
     )
     SELECT * FROM expired
     UNION ALL
     SELECT * FROM retrying`,
  );
  for (const session of result.rows) {
    try {
      await forceClientOffline(session);
      await database().query(
        `UPDATE captive_hotspot_sessions
         SET status = 'expired', hotspot_password_encrypted = NULL,
             error_code = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [session.id],
      );
      await recordEvent(session.tenant_id, session.id, "router.access_expired", {
        routerId: session.router_id,
      });
      // Send SMS notification (non-blocking)
      try {
        const notificationService = require("./notificationService");
        const phone = session.phone || "";
        if (phone && phone !== "voucher" && /^254/.test(phone)) {
          notificationService
            .triggerSMS("hotspot_access_expired", {
              customer: { phone },
              planName: session.plan_name || "Hotspot",
            })
            .catch(() => {});
        }
      } catch (smsErr) {
        // Non-fatal
      }
    } catch (error) {
      logger.error("Expired hotspot access could not be removed from router", {
        sessionId: session.id,
        routerId: session.router_id,
        error: error.message,
      });
      await database().query(
        `UPDATE captive_hotspot_sessions
         SET status = 'expiration_cleanup_failed', error_code = 'router_cleanup_failed',
             error_message = 'The router could not be reached to remove expired access.',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [session.id],
      );
      await recordEvent(
        session.tenant_id,
        session.id,
        "router.expiration_cleanup_failed",
        { message: error.message.slice(0, 300) },
      );
    }
  }
}

async function reconcileStaleExpirations() {
  // A crash between marking a session expiration_pending and removing the
  // RouterOS user would otherwise strand it forever. Make those rows eligible
  // for the existing cleanup retry path on startup.
  await database().query(
    `UPDATE captive_hotspot_sessions
     SET status = 'expiration_cleanup_failed',
         updated_at = CURRENT_TIMESTAMP - INTERVAL '6 minutes'
     WHERE status = 'expiration_pending'`,
  );
}

// Android only revalidates a network it has already validated when its
// data-stall detector fires, so an expired client needs a short DNS outage to
// notice the loss of access. Bursts only start while the client is actually
// sending traffic: an idle phone would never see them, and leaving DNS off
// permanently would stop the captive probe from resolving its own hostname.
const dnsStallBursts = new Map();

async function refreshExpiredClientStalls() {
  const manager = require("./routerConnectionManager");
  const result = await database().query(
    `SELECT id, router_id, client_ip
       FROM captive_hotspot_sessions
      WHERE status IN ('expired', 'expiration_pending', 'expiration_cleanup_failed')
        AND client_ip IS NOT NULL
        AND expires_at > CURRENT_TIMESTAMP - INTERVAL '24 hours'`,
  );
  const byRouter = new Map();
  for (const session of result.rows) {
    if (!IS_IPV4.test(session.client_ip)) {continue;}
    if (!byRouter.has(session.router_id)) {byRouter.set(session.router_id, []);}
    byRouter.get(session.router_id).push(session);
  }
  const now = Date.now();
  for (const [routerId, sessions] of byRouter) {
    const connections = await manager
      .print(routerId, "/ip/firewall/connection", ".id,src-address")
      .catch(() => []);
    const active = new Set(
      connections.map((row) => String(row["src-address"] || "").split(":")[0]),
    );
    for (const session of sessions) {
      if (!active.has(session.client_ip)) {continue;}
      const last = dnsStallBursts.get(session.id) || 0;
      if (now - last < DNS_STALL_COOLDOWN_MS) {continue;}
      try {
        await removeAddressListEntries(
          routerId,
          DNS_STALL_LIST,
          (entry) => entry.comment === `dns-stall:${session.id}` ||
            entry.address === session.client_ip,
        );
        await manager.executeCommand(routerId, "/ip/firewall/address-list/add", {
          address: session.client_ip,
          list: DNS_STALL_LIST,
          comment: `dns-stall:${session.id}`,
          timeout: DNS_STALL_TIMEOUT,
        });
        dnsStallBursts.set(session.id, now);
      } catch (error) {
        logger.warn("Could not start hotspot DNS stall burst", {
          sessionId: session.id,
          routerId,
          error: error.message,
        });
      }
    }
  }
}

function startExpiryWorker() {
  ensureHotspotEnforcement().catch((error) => {
    logger.error("Hotspot firewall enforcement setup failed", {
      error: error.message,
    });
  });
  reconcileStaleExpirations().catch((error) => {
    logger.error("Captive hotspot expiry reconciliation failed", {
      error: error.message,
    });
  });
  const timer = setInterval(() => {
    expireHotspotSessions()
      .catch((error) => {
        logger.error("Captive hotspot expiry worker failed", {
          error: error.message,
        });
      })
      .finally(() => {
        refreshExpiredClientStalls().catch((error) => {
          logger.error("Hotspot DNS stall refresh failed", {
            error: error.message,
          });
        });
      });
  }, 30000);
  timer.unref();
  // Re-apply enforcement periodically. A restart while the router is offline
  // would otherwise leave stale rules (for example DNS scoped to the wrong
  // address-list) until the next manual action.
  const enforcementTimer = setInterval(() => {
    ensureHotspotEnforcement().catch((error) => {
      logger.warn("Periodic hotspot enforcement failed", {
        error: error.message,
      });
    });
  }, 5 * 60 * 1000);
  enforcementTimer.unref();
  return timer;
}

module.exports = {
  normalizeMac,
  parsePrivateIpv4,
  validateRedirect,
  resolveHotspotGateway,
  safeOriginalUrl,
  getRouter,
  listPlans,
  findActiveSession,
  findOpenSession,
  createPendingSession,
  attachCheckout,
  markInitiationFailed,
  findByCheckoutRequestId,
  findByToken,
  noteStatusCheck,
  recordProviderFailure,
  markPaymentConfirmed,
  handleProviderVerification,
  authorizePaidSession,
  redeemMpesaCode,
  redeemVoucherCode,
  publicSession,
  listSessions,
  findSessionForAdminRetry,
  suspendHotspotSession,
  renewHotspotSession,
  deleteHotspotSession,
  bulkSessionAction,
  syncActiveSessionsToPlan,
  isMacOnline,
  findExpiringSessions,
  listEvents,
  expireHotspotSessions,
  startExpiryWorker,
  refreshExpiredClientStalls,
  clearClientConnections,
  removeHotspotHost,
  removeHotspotCookie,
  blockExpiredClient,
  unblockHotspotClient,
  forceClientOffline,
  ensureUnauthenticatedJump,
  disableHotspotCookieLogin,
  ensureExpiredClientRules,
  resolvePortalAddresses,
  ensureCaptivePortalDetection,
  ensureHotspotDnsAccess,
  ensureExpiredClientRedirects,
  ensurePortalUnauthAccess,
  sanitizeHotspotWalledGarden,
  ensureCaptivePortalApi,
  ensureHotspotEnforcement,
  money,
};
