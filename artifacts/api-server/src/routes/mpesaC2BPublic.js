/**
 * M-Pesa Daraja C2B public webhook endpoints.
 * These MUST be mounted WITHOUT the authenticate middleware — Safaricom
 * sends no auth headers when calling Validation / Confirmation URLs.
 */

const express = require('express');
const crypto = require('crypto');
const { paymentLimiter } = require('../middleware/rateLimiter');
const billing = require('../services/billingData');
const notificationService = require('../services/notificationService');
const alertSystem = require('../services/alertSystem');
const autoProvision = require('../services/autoProvision');

const router = express.Router();
router.use(paymentLimiter);
const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000001";
const C2B_TENANT_ID = process.env.MPESA_C2B_TENANT_ID || DEFAULT_TENANT_ID;

// Safaricom sends no auth headers, so the callback URL must carry a shared
// secret (e.g. https://host/api/payments/mpesa/c2b/confirm?key=<secret>).
function isAuthorized(req) {
  const expected = process.env.MPESA_C2B_SECRET;
  if (!expected) {
    console.error('[C2B] MPESA_C2B_SECRET is not configured; callbacks rejected');
    return false;
  }
  const provided = req.query.key || req.headers['x-mpesa-secret'] || '';
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireSecret(req, res, next) {
  if (!isAuthorized(req)) {
    return res.status(403).json({ ResultCode: 1, ResultDesc: 'Unauthorized' });
  }
  next();
}

// ── 1. Validation URL ────────────────────────────────────────────────────────
// Safaricom calls this before processing payment. Must respond within 8 s.
// Return ResultCode 0 = accept, 1 = reject.
router.post('/validate', requireSecret, (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// ── 2. Confirmation URL ──────────────────────────────────────────────────────
// Safaricom calls when payment is finalised. Respond immediately, then process.
router.post('/confirm', requireSecret, async (req, res) => {
  // Always ack immediately — Safaricom has a strict timeout
  res.json({ ResultCode: 0, ResultDesc: 'Success' });

  try {
    const {
      TransID,
      TransAmount,
      MSISDN,
      BillRefNumber,
      FirstName,
      MiddleName,
      LastName,
    } = req.body;

    if (!TransID || !TransAmount) return;

    const amount   = Number(TransAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      console.warn(`[C2B] Rejected invalid amount ${TransAmount} for ${TransID}`);
      return;
    }
    const phone    = (MSISDN || '').replace(/\D/g, '');
    const ref      = (BillRefNumber || '').trim();
    const senderName = [FirstName, MiddleName, LastName].filter(Boolean).join(' ');

    // Idempotency — skip if this M-Pesa receipt was already recorded
    if (global.db) {
      const dup = await global.db.query(
        'SELECT id FROM payments WHERE reference = $1 LIMIT 1',
        [TransID]
      );
      if (dup.rows.length > 0) return;
    }

    // Match to a customer: invoice number, account number, then phone
    let invoice  = null;
    let customer = null;

    if (ref && global.db) {
      const inv = await global.db.query(
        `SELECT i.*, c.id AS cid, c.name AS cname, c.phone AS cphone, c.tenant_id AS ctenant
         FROM invoices i JOIN customers c ON c.id = i.customer_id
         WHERE UPPER(i.invoice_number) = UPPER($1)
           AND (i.tenant_id = $2 OR i.tenant_id IS NULL) LIMIT 1`,
        [ref, C2B_TENANT_ID]
      );
      if (inv.rows.length > 0) {
        const row = inv.rows[0];
        invoice  = row;
        customer = { id: row.cid, name: row.cname, phone: row.cphone || phone, tenant_id: row.ctenant };
      }
    }

    if (!customer && ref && global.db) {
      const cust = await global.db.query(
        `SELECT * FROM customers
         WHERE UPPER(TRIM(account_number)) = UPPER(TRIM($1))
           AND (tenant_id = $2 OR tenant_id IS NULL) LIMIT 1`,
        [ref, C2B_TENANT_ID]
      );
      if (cust.rows.length > 0) {
        customer = cust.rows[0];
        const inv = await global.db.query(
          `SELECT * FROM invoices WHERE customer_id = $1 AND status IN ('pending','partial')
           ORDER BY due_date ASC LIMIT 1`,
          [customer.id]
        );
        invoice = inv.rows[0] || null;
      }
    }

    if (!customer && phone && global.db) {
      const intl   = phone.startsWith('254') ? phone : '254' + (phone.startsWith('0') ? phone.slice(1) : phone);
      const local  = '0' + intl.slice(3);
      const cust   = await global.db.query(
        `SELECT * FROM customers WHERE phone IN ($1,$2,$3)
           AND (tenant_id = $4 OR tenant_id IS NULL) LIMIT 1`,
        [phone, intl, local, C2B_TENANT_ID]
      );
      if (cust.rows.length > 0) {
        customer = cust.rows[0];
        const inv = await global.db.query(
          `SELECT * FROM invoices WHERE customer_id = $1 AND status IN ('pending','partial')
           ORDER BY due_date ASC LIMIT 1`,
          [customer.id]
        );
        invoice = inv.rows[0] || null;
      }
    }

    if (!customer) {
      console.warn(`[C2B] Unmatched payment ${TransID} KES ${amount} from ${phone} ref="${ref}" sender="${senderName}"`);
      return;
    }

    const payment = await billing.createPayment({
      invoice_id:     invoice?.id || null,
      customer_id:    customer.id,
      amount,
      method:         'mpesa_paybill',
      reference:      TransID,
      receipt_number: TransID,
      tenant_id: customer.tenant_id || C2B_TENANT_ID,
      notes: `M-Pesa C2B${senderName ? ' - ' + senderName : ''}${phone ? ' (' + phone + ')' : ''}`,
    });

    // Fire-and-forget side-effects
    notificationService.triggerSMS('payment_received', { customer, invoice, payment })
      .catch(e => console.error('[C2B] SMS error:', e.message));

    // Customer payments accumulate as credit and only activate the plan once
    // the full price is covered; partial/over payments carry forward.
    require("../services/customerPaymentService")
      .applyPayment(customer.id, amount, TransID)
      .then((result) => {
        console.log(`[C2B] Credit applied for ${customer.name}: activated=${result.activated} balance=${result.balance} remaining=${result.remaining}`);
      })
      .catch(e => console.error('[C2B] Customer payment error:', e.message));

    alertSystem.sendPaymentReceived(customer.id, amount, invoice?.invoice_number || ref, TransID)
      .catch(e => console.error('[C2B] Alert error:', e.message));

    console.log(`[C2B] ✓ KES ${amount} from ${customer.name} (${phone}) receipt ${TransID}`);
  } catch (e) {
    console.error('[C2B] Confirm processing error:', e.message);
  }
});

module.exports = router;
