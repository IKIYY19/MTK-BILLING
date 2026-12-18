/**
 * Reconciles M-Pesa STK Push payments whose callbacks never reached the app.
 *
 * Safaricom callbacks can be lost (network blip, app restart, misconfigured
 * callback URL). This poller asks Daraja for the authoritative status of every
 * pending STK session and completes the payment + customer credit. It is the
 * safety net that guarantees a paid customer is never left without service.
 */
const logger = require("../utils/logger");
const paymentSessions = require("../services/paymentSessions");
const billing = require("../services/billingData");
const { withTenantTransaction } = require("../db");
const { withSystemTenant } = require("../db/tenantScope");

let started = false;
let busy = false;

async function completeSession(session, verification) {
  const checkoutRequestId = session.checkout_request_id || session.checkoutRequestId;
  return withSystemTenant(() => withTenantTransaction(async (client) => {
    const claimed = await paymentSessions.claimForCompletion(checkoutRequestId, client);
    if (!claimed) {
      return null;
    }
    const payment = await billing.createPayment({
      invoice_id: claimed.invoice_id,
      customer_id: claimed.customer_id,
      amount: claimed.amount,
      method: claimed.method || "mpesa_stk",
      reference: verification.mpesaReceipt,
      gateway_transaction_id: checkoutRequestId,
      notes: `M-Pesa STK Push (reconciled) - ${claimed.phone || ""}`,
      provider_response: { verification },
    }, client);
    await paymentSessions.markCompleted(checkoutRequestId, {
      payment_id: payment.id,
      mpesaReceipt: verification.mpesaReceipt,
      provider_response: { verification },
    }, client);
    return payment;
  }));
}

async function reconcile() {
  if (busy || !global.dbAvailable || !global.db) {
    return;
  }
  busy = true;
  try {
    // A session stuck in "processing" (e.g. the app died mid-transaction) with
    // no payment attached is safe to retry.
    await global.db.query(
      `UPDATE payment_sessions
       SET status = 'pending', updated_at = CURRENT_TIMESTAMP
       WHERE payment_id IS NULL AND status = 'processing'
         AND updated_at < NOW() - INTERVAL '2 minutes'`,
    );

    const result = await global.db.query(
      `SELECT * FROM payment_sessions
       WHERE method = 'mpesa_stk' AND payment_id IS NULL
         AND status IN ('pending', 'failed')
         AND created_at >= NOW() - INTERVAL '48 hours'
       ORDER BY created_at ASC LIMIT 100`,
    );
    if (!result.rows.length) {
      return;
    }

    const mpesa = await require("../routes/payments").getMpesaService();
    for (const session of result.rows) {
      const checkoutRequestId = session.checkout_request_id || session.checkoutRequestId;
      if (!checkoutRequestId) {
        continue;
      }
      try {
        const verification = await mpesa.checkStkStatus(checkoutRequestId);
        if (!verification.success || !verification.mpesaReceipt) {
          continue;
        }
        const payment = await completeSession(session, verification);
        if (!payment) {
          continue;
        }
        if (session.customer_id) {
          await require("../services/customerPaymentService").applyPayment(
            session.customer_id,
            Number(session.amount),
            verification.mpesaReceipt,
          );
        }
        logger.info("[STK Reconcile] Completed pending payment", {
          checkout: checkoutRequestId,
          receipt: verification.mpesaReceipt,
          amount: session.amount,
          customer: session.customer_id,
        });
      } catch (error) {
        logger.warn("[STK Reconcile] session failed", {
          checkout: checkoutRequestId, error: error.message,
        });
      }
    }
  } finally {
    busy = false;
  }
}

function startCron() {
  if (started) {
    return false;
  }
  started = true;
  setTimeout(reconcile, 60_000).unref?.();
  setInterval(reconcile, 120_000).unref?.();
  logger.info("[STK Reconcile] Scheduler enabled (2m)");
  return true;
}

module.exports = { startCron, reconcile };
