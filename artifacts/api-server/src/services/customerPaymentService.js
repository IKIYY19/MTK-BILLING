/**
 * Customer payment credits.
 *
 * Payments are accumulated in a per-customer balance. A subscription is only
 * activated/renewed when the balance covers the full plan price. Partial
 * payments stay as credit and overpayments carry forward to the next renewal.
 */
const { v4: uuidv4 } = require("uuid");

function db() {
  return global.dbAvailable ? global.db : null;
}

async function getPlanForCustomer(customerId) {
  const billing = require("./billingData");
  const subs = await billing.listSubscriptions();
  const sub = subs.find((s) => s.customer_id === customerId) || null;
  if (!sub) {return { subscription: null, plan: null, price: 0 };}
  const plan = sub.plan_id ? await billing.getPlanById(sub.plan_id) : null;
  return { subscription: sub, plan, price: Number(plan?.price || 0) };
}

async function getCredit(customerId) {
  if (!db()) {return { customer_id: customerId, balance: 0 };}
  const result = await db().query(
    "SELECT * FROM customer_credits WHERE customer_id = $1",
    [customerId],
  );
  if (result.rows.length) {return result.rows[0];}
  const created = await db().query(
    "INSERT INTO customer_credits (customer_id, balance) VALUES ($1, 0) RETURNING *",
    [customerId],
  );
  return created.rows[0];
}

async function getStatus(customerId) {
  if (!db()) {
    return { balance: 0, plan_price: 0, remaining: 0, can_activate: false };
  }
  const credit = await getCredit(customerId);
  const { subscription, plan, price } = await getPlanForCustomer(customerId);
  const balance = Number(credit.balance || 0);
  const isActive = Boolean(
    subscription && subscription.status === "active" &&
    subscription.end_date && new Date(subscription.end_date).getTime() > Date.now(),
  );
  const remaining = isActive ? 0 : Math.max(0, price - balance);
  return {
    balance,
    plan_price: price,
    remaining,
    active: isActive,
    can_activate: isActive || (price > 0 && balance >= price),
    subscription: subscription
      ? { id: subscription.id, status: subscription.status, end_date: subscription.end_date }
      : null,
    plan_name: plan?.name || null,
  };
}

async function applyPayment(customerId, amount, reference = "") {
  const database = db();
  if (!database) {throw new Error("PostgreSQL storage unavailable");}
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Payment amount must be positive");
  }

  const { pool } = require("../db");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const creditResult = await client.query(
      "SELECT * FROM customer_credits WHERE customer_id = $1 FOR UPDATE",
      [customerId],
    );
    let balance = creditResult.rows.length
      ? Number(creditResult.rows[0].balance || 0)
      : 0;
    balance += value;

    await client.query(
      `INSERT INTO customer_credit_transactions
        (id, customer_id, type, amount, balance_after, reference)
       VALUES ($1, $2, 'credit', $3, $4, $5)`,
      [uuidv4(), customerId, value, balance, reference || null],
    );

    const billing = require("./billingData");
    const subs = await billing.listSubscriptions();
    const sub = subs.find((s) => s.customer_id === customerId) || null;
    const plan = sub?.plan_id ? await billing.getPlanById(sub.plan_id) : null;
    const price = Number(plan?.price || 0);

    const expired = sub && sub.end_date && new Date(sub.end_date).getTime() < Date.now();
    const needsActivation = sub &&
      (sub.status === "pending" || sub.status === "suspended" || (sub.status === "active" && expired));

    let activated = false;
    let newEndDate = sub?.end_date || null;

    if (needsActivation && price > 0 && balance >= price) {
      balance -= price;
      const validity = require("./validity");
      const minutes = validity.totalMinutes(plan || {}) || 30 * 1440;
      const base = (sub.end_date && new Date(sub.end_date).getTime() > Date.now())
        ? new Date(sub.end_date)
        : new Date();
      newEndDate = new Date(base.getTime() + minutes * 60000).toISOString();

      await client.query(
        `UPDATE subscriptions
         SET status = 'active', end_date = $1, last_sync_status = NULL,
             last_sync_error = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [newEndDate, sub.id],
      );
      await client.query(
        `INSERT INTO customer_credit_transactions
          (id, customer_id, type, amount, balance_after, reference)
         VALUES ($1, $2, 'debit', $3, $4, $5)`,
        [uuidv4(), customerId, price, balance, reference || null],
      );
      activated = true;
    }

    await client.query(
      `INSERT INTO customer_credits (customer_id, balance, updated_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (customer_id) DO UPDATE
       SET balance = EXCLUDED.balance, updated_at = CURRENT_TIMESTAMP`,
      [customerId, balance],
    );

    await client.query("COMMIT");

    if (activated && sub?.pppoe_username) {
      // Push the full-access profile back to the router after commit.
      try {
        const provisioning = require("./mikrotikProvisioning");
        // Use the freshly-updated state directly. Re-reading from a cache
        // could still show "suspended" and re-apply the payment wall.
        const activeSubscription = {
          ...sub,
          status: "active",
          end_date: newEndDate,
          plan: plan || sub.plan,
        };
        await provisioning.reconcileSubscription(activeSubscription, { clearWall: true });
      } catch (error) {
        require("../utils/logger").warn("[CustomerPayment] router sync failed", {
          error: error.message,
        });
      }
      // Re-enable the FreeRADIUS user too. Suspension writes Auth-Type=Reject;
      // without this the customer authenticates against RADIUS but is always
      // rejected, even after paying.
      try {
        const radiusSync = require("./radiusSync");
        if (await radiusSync.isRadiusEnabled()) {
          await radiusSync.reconcileRadiusUser(activeSubscription);
        }
      } catch (error) {
        require("../utils/logger").warn("[CustomerPayment] RADIUS sync failed", {
          error: error.message,
        });
      }
      try {
        const notification = require("./notificationService");
        await notification.triggerSMS("service_restored", {
          customer: await billing.getCustomerById(customerId),
          amount,
          mpesa_receipt: reference || "",
          plan_name: plan?.name || "Active",
          company_name: process.env.COMPANY_NAME || "Your ISP",
        });
      } catch {}
    }

    return {
      success: true,
      activated,
      balance,
      plan_price: price,
      remaining: Math.max(0, price - balance),
      end_date: newEndDate,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { getStatus, applyPayment, getCredit };
