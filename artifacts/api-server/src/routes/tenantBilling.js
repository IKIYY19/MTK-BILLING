/**
 * Tenant platform subscription: trial status, usage, M-Pesa payments.
 * Mounted at /api/tenant-billing (authenticated).
 */

const express = require("express");
const router = express.Router();
const { authenticate, requireRole, ROLES } = require("../middleware/auth");
const tenantBilling = require("../services/tenantBillingService");
const { audit } = require("../utils/audit");

function tenantIdOf(req) {
  return req.user?.tenant_id || req.tenantId;
}

router.use(authenticate);

router.get("/status", async (req, res) => {
  try {
    const tenantId = tenantIdOf(req);
    if (!tenantId) {
      return res.status(400).json({ error: "Tenant context required" });
    }
    res.json(await tenantBilling.getStatus(tenantId));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/payments", async (req, res) => {
  try {
    const tenantId = tenantIdOf(req);
    const status = await tenantBilling.getStatus(tenantId);
    res.json(status.payments);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/checkout", async (req, res) => {
  try {
    const tenantId = tenantIdOf(req);
    if (!tenantId) {
      return res.status(400).json({ error: "Tenant context required" });
    }
    const { plan, phone } = req.body || {};
    const result = await tenantBilling.startPayment({ tenantId, plan, phone });
    audit.custom({
      action: "TENANT_PAYMENT_INITIATED",
      entityType: "tenant_subscription",
      entityId: tenantId,
      userId: req.user?.id,
      userName: req.user?.name,
      userRole: req.user?.role,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      details: { plan, amount: result.amount, reference: result.reference },
    });
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Admin reconciliation for a payment Safaricom confirmed but whose callback
// lost the receipt metadata (the STK query endpoint never returns it).
router.post("/reconcile", requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const { payment_id, mpesa_receipt } = req.body || {};
    if (!payment_id || !mpesa_receipt) {
      return res.status(400).json({ error: "payment_id and mpesa_receipt are required" });
    }
    const result = await tenantBilling.reconcilePayment(payment_id, String(mpesa_receipt));
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post("/verify", async (req, res) => {
  try {
    const tenantId = tenantIdOf(req);
    const { payment_id } = req.body || {};
    if (!payment_id) {
      return res.status(400).json({ error: "payment_id is required" });
    }
    const result = await tenantBilling.verifyPayment(payment_id);
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

module.exports = router;
