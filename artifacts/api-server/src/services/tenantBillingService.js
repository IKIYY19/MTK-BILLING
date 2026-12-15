/**
 * Platform billing for tenants (ISP owners).
 *
 * Tenants get a 5-day trial, a 2-day grace period, then read-only access until
 * they pay. The Basic tier is Ksh 500/month while they stay within the client
 * and collected-revenue limits; exceeding either requires the Ksh 1,000/month
 * Pro tier. All money is collected with M-Pesa STK Push.
 */

const { getDb } = require("../db");
const { withSystemTenant } = require("../db/tenantScope");

const DAY = 24 * 60 * 60 * 1000;
const STATUS_CACHE_MS = 30 * 1000;
const statusCache = new Map();

function clearStatusCache(tenantId) {
  if (tenantId) {
    statusCache.delete(tenantId);
  } else {
    statusCache.clear();
  }
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function config() {
  return {
    trialDays: numberEnv("TENANT_TRIAL_DAYS", 5),
    graceDays: numberEnv("TENANT_GRACE_DAYS", 2),
    basicPrice: numberEnv("TENANT_BASIC_PRICE", 500),
    proPrice: numberEnv("TENANT_PRO_PRICE", 1000),
    clientLimit: numberEnv("TENANT_CLIENT_LIMIT", 100),
    revenueLimit: numberEnv("TENANT_REVENUE_LIMIT", 7500),
  };
}

function priceFor(plan) {
  const cfg = config();
  return plan === "pro" ? cfg.proPrice : cfg.basicPrice;
}

function referenceFor(tenantId) {
  // Safaricom limits AccountReference to 12 characters.
  const tenantPart = String(tenantId).replace(/-/g, "").slice(0, 5).toUpperCase();
  const suffix = Date.now().toString(36).toUpperCase().slice(-4);
  return `TNT${tenantPart}${suffix}`.slice(0, 12);
}

async function ensureSubscription(tenantId) {
  return withSystemTenant(async () => {
    const db = getDb();
    const cfg = config();
    const days = Math.max(1, Math.floor(cfg.trialDays));
    await db.query(
      `INSERT INTO tenant_subscriptions (tenant_id, plan, status, trial_ends_at)
       VALUES ($1, 'trial', 'trial', NOW() + ($2::int * INTERVAL '1 day'))
       ON CONFLICT (tenant_id) DO NOTHING`,
      [tenantId, days],
    );
    const result = await db.query(
      "SELECT * FROM tenant_subscriptions WHERE tenant_id = $1",
      [tenantId],
    );
    return result.rows[0];
  });
}

function parseDate(value) {
  return value ? new Date(value) : null;
}

async function getStatus(tenantId) {
  const cached = statusCache.get(tenantId);
  if (cached && Date.now() - cached.at < STATUS_CACHE_MS) {
    return cached.value;
  }
  const cfg = config();
  const sub = await ensureSubscription(tenantId);
  const now = new Date();

  const [clientsResult, revenueResult, paymentsResult] = await withSystemTenant(
    async () => {
      const db = getDb();
      const clients = await db.query(
        "SELECT COUNT(*)::int AS count FROM customers WHERE tenant_id = $1",
        [tenantId],
      );
      // Count all money actually collected in the system for this tenant:
      // customer invoice payments plus paid platform subscription fees.
      const revenue = await db.query(
        `SELECT (
           (SELECT COALESCE(SUM(p.amount), 0)
            FROM payments p JOIN customers c ON c.id = p.customer_id
            WHERE c.tenant_id = $1 AND p.received_at >= date_trunc('month', NOW()))
           +
           (SELECT COALESCE(SUM(amount), 0)
            FROM tenant_platform_payments
            WHERE tenant_id = $1 AND status = 'paid'
              AND paid_at >= date_trunc('month', NOW()))
         )::numeric AS total`,
        [tenantId],
      );
      const payments = await db.query(
        `SELECT id, plan, amount, reference, status, mpesa_receipt, provider_response, created_at, paid_at
         FROM tenant_platform_payments WHERE tenant_id = $1
         ORDER BY created_at DESC LIMIT 10`,
        [tenantId],
      );
      return [clients, revenue, payments];
    },
  );

  const clientCount = Number(clientsResult.rows[0]?.count || 0);
  const revenue = Number(revenueResult.rows[0]?.total || 0);
  const trialEndsAt = parseDate(sub.trial_ends_at);
  const paidUntil = parseDate(sub.paid_until);
  const paidActive = paidUntil && paidUntil.getTime() > now.getTime();

  let status;
  let daysLeft = 0;
  if (paidActive) {
    status = "active";
    daysLeft = Math.ceil((paidUntil.getTime() - now.getTime()) / DAY);
  } else if (trialEndsAt && trialEndsAt.getTime() > now.getTime()) {
    status = "trial";
    daysLeft = Math.ceil((trialEndsAt.getTime() - now.getTime()) / DAY);
  } else {
    const anchor =
      paidUntil && paidUntil > trialEndsAt ? paidUntil : trialEndsAt;
    const graceEndsAt = parseDate(sub.grace_ends_at) ||
      new Date(anchor.getTime() + cfg.graceDays * DAY);
    status = now.getTime() <= graceEndsAt.getTime() ? "grace" : "suspended";
  }

  const plan = paidActive ? sub.plan : status === "trial" ? "trial" : sub.plan;
  const needsUpgrade =
    plan === "basic" &&
    (clientCount > cfg.clientLimit || revenue > cfg.revenueLimit);
  const upgradeReason = !needsUpgrade
    ? null
    : clientCount > cfg.clientLimit
      ? `You have ${clientCount} clients (Basic limit: ${cfg.clientLimit})`
      : `You have collected Ksh ${revenue.toLocaleString()} this month (Basic limit: Ksh ${cfg.revenueLimit.toLocaleString()})`;

  const result = {
    tenant_id: tenantId,
    plan,
    status,
    is_read_only: status === "suspended",
    days_left: daysLeft,
    trial_started_at: sub.trial_started_at,
    trial_ends_at: sub.trial_ends_at,
    grace_ends_at: sub.grace_ends_at || null,
    paid_until: sub.paid_until || null,
    prices: { basic: cfg.basicPrice, pro: cfg.proPrice },
    limits: { clients: cfg.clientLimit, revenue: cfg.revenueLimit },
    usage: { clients: clientCount, revenue },
    needs_upgrade: needsUpgrade,
    upgrade_reason: upgradeReason,
    required_plan: needsUpgrade ? "pro" : null,
    payments: paymentsResult.rows,
    message:
      status === "suspended"
        ? "Your trial has ended and the grace period is over. Pay to restore access."
        : status === "grace"
          ? "Grace period active. Pay to keep full access."
          : status === "trial"
            ? `Trial active — ${daysLeft} day${daysLeft === 1 ? "" : "s"} left.`
            : needsUpgrade
              ? upgradeReason
              : null,
  };
  statusCache.set(tenantId, { at: Date.now(), value: result });
  return result;
}

async function startPayment({ tenantId, plan, phone }) {
  const cfg = config();
  if (!["basic", "pro"].includes(plan)) {
    throw Object.assign(new Error("Unknown plan"), { status: 400 });
  }
  if (!phone || String(phone).replace(/\D/g, "").length < 9) {
    throw Object.assign(new Error("A valid M-Pesa phone number is required"), {
      status: 400,
    });
  }
  const amount = priceFor(plan);
  const reference = referenceFor(tenantId);

  const payment = await withSystemTenant(async () => {
    const db = getDb();
    const result = await db.query(
      `INSERT INTO tenant_platform_payments
        (tenant_id, plan, amount, phone, reference, status)
       VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
      [tenantId, plan, amount, String(phone), reference],
    );
    return result.rows[0];
  });

  // Loaded lazily to avoid a circular dependency with the payments router.
  const paymentsRoutes = require("../routes/payments");
  const mpesa = await paymentsRoutes.getMpesaService();
  const result = await mpesa.stkPush(
    phone,
    amount,
    reference,
    "Platform fee",
  );

  if (!result.success) {
    await withSystemTenant(async () => {
      await getDb().query(
        "UPDATE tenant_platform_payments SET status='failed', provider_response=$2 WHERE id=$1",
        [payment.id, JSON.stringify(result)],
      );
    });
    throw Object.assign(new Error(result.message || "STK push failed"), {
      status: 502,
    });
  }

  await withSystemTenant(async () => {
    await getDb().query(
      `UPDATE tenant_platform_payments
       SET checkout_request_id = $2, merchant_request_id = $3, provider_response = $4
       WHERE id = $1`,
      [
        payment.id,
        result.checkoutRequestId,
        result.merchantRequestId,
        JSON.stringify(result),
      ],
    );
  });

  return {
    payment_id: payment.id,
    reference,
    amount,
    plan,
    checkout_request_id: result.checkoutRequestId,
    message: result.message || "Check your phone to approve the payment",
  };
}

async function finalizePayment(payment, verification) {
  return withSystemTenant(async () => {
    const db = getDb();
    if (payment.status === "paid") {
      return { alreadyPaid: true };
    }
    const now = new Date();
    const sub = await ensureSubscription(payment.tenant_id);
    const current = sub.paid_until ? new Date(sub.paid_until) : now;
    const base = current.getTime() > now.getTime() ? current : now;
    const paidUntil = new Date(base.getTime() + 30 * DAY);

    await db.query(
      `UPDATE tenant_platform_payments
       SET status='paid', mpesa_receipt=$2, paid_at=NOW(), provider_response=$3
       WHERE id=$1`,
      [
        payment.id,
        verification.mpesaReceipt || null,
        JSON.stringify(verification || {}),
      ],
    );
    await db.query(
      `UPDATE tenant_subscriptions
       SET plan=$2, status='active', paid_until=$3, last_payment_id=$4, updated_at=NOW()
       WHERE tenant_id=$1`,
      [payment.tenant_id, payment.plan, paidUntil.toISOString(), payment.id],
    );
    clearStatusCache(payment.tenant_id);
    return { alreadyPaid: false, paid_until: paidUntil.toISOString() };
  });
}

/** Returns true when this checkout belongs to platform billing. */
async function handleCallback(checkoutRequestId, verification) {
  if (!checkoutRequestId) {
    return false;
  }
  return withSystemTenant(async () => {
    const db = getDb();
    const result = await db.query(
      "SELECT * FROM tenant_platform_payments WHERE checkout_request_id = $1",
      [checkoutRequestId],
    );
    const payment = result.rows[0];
    if (!payment) {
      return false;
    }
    const resultCode = verification.resultCode === null || verification.resultCode === undefined
      ? null
      : String(verification.resultCode);
    if (verification.success) {
      const expected = Math.round(Number(payment.amount) * 100);
      const received = Math.round(Number(verification.amount || 0) * 100);
      if (received && received !== expected) {
        await db.query(
          "UPDATE tenant_platform_payments SET status='failed', provider_response=$2 WHERE id=$1",
          [payment.id, JSON.stringify(verification)],
        );
        return true;
      }
      await finalizePayment(payment, verification);
    } else if (resultCode !== null && resultCode !== '0') {
      await db.query(
        "UPDATE tenant_platform_payments SET status='failed', provider_response=$2 WHERE id=$1",
        [payment.id, JSON.stringify(verification)],
      );
    }
    return true;
  });
}

/**
 * Finalise a payment Safaricom confirmed but whose callback lost the receipt
 * metadata. The receipt is taken from the customer's M-Pesa confirmation SMS.
 */
async function reconcilePayment(paymentId, mpesaReceipt) {
  return withSystemTenant(async () => {
    const db = getDb();
    const result = await db.query(
      "SELECT * FROM tenant_platform_payments WHERE id = $1",
      [paymentId],
    );
    const payment = result.rows[0];
    if (!payment) {
      throw Object.assign(new Error("Payment not found"), { status: 404 });
    }
    if (payment.status === "paid") {return { alreadyPaid: true };}
    return finalizePayment(payment, {
      success: true,
      resultCode: "0",
      mpesaReceipt: String(mpesaReceipt || ""),
      amount: payment.amount,
      description: "Reconciled with M-Pesa receipt from confirmation SMS",
    });
  });
}

async function verifyPayment(paymentId) {
  return withSystemTenant(async () => {
    const db = getDb();
    const result = await db.query(
      "SELECT * FROM tenant_platform_payments WHERE id = $1",
      [paymentId],
    );
    const payment = result.rows[0];
    if (!payment || !payment.checkout_request_id) {
      throw Object.assign(new Error("Payment not found"), { status: 404 });
    }
    const paymentsRoutes = require("../routes/payments");
    const mpesa = await paymentsRoutes.getMpesaService();
    const verification = await mpesa.checkStkStatus(payment.checkout_request_id);
    if (verification.success && verification.mpesaReceipt) {
      await finalizePayment(payment, verification);
    }
    return { verified: !!(verification.success && verification.mpesaReceipt), verification };
  });
}

module.exports = {
  config,
  priceFor,
  ensureSubscription,
  getStatus,
  startPayment,
  handleCallback,
  verifyPayment,
  reconcilePayment,
};
