const express = require("express");
const { getDb } = require("../db");
const router = express.Router();
const {
  publicRegistrationLimiter,
  publicPaymentConfirmLimiter,
} = require("../middleware/rateLimiter");
const { v4: uuidv4 } = require("uuid");

const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000001";



// GET /api/public/hotspot-plans - Preview plans without a router session
router.get("/hotspot-plans", async (req, res) => {
  try {
    const db = getDb();
    const requestedTenantId = req.tenantId || DEFAULT_TENANT_ID;
    let routerId = String(req.query.router_id || "");
    let routerName = "";
    let tenantId = requestedTenantId;
    if (routerId) {
      const found = await db.query(
        `SELECT id, name, tenant_id FROM mikrotik_connections
         WHERE id = $1 AND (tenant_id = $2 OR tenant_id IS NULL)`,
        [routerId, requestedTenantId],
      );
      if (found.rows.length === 0) {return res.status(404).json({ error: "Router not found" });}
      routerName = found.rows[0].name;
      tenantId = found.rows[0].tenant_id || requestedTenantId;
    } else {
      const found = await db.query(
        `SELECT id, name, tenant_id FROM mikrotik_connections
         WHERE tenant_id = $1 OR tenant_id IS NULL ORDER BY name LIMIT 1`,
        [requestedTenantId],
      );
      if (found.rows.length === 0) {return res.json({ router: { name: "" }, plans: [] });}
      routerId = found.rows[0].id;
      routerName = found.rows[0].name;
      tenantId = found.rows[0].tenant_id || requestedTenantId;
    }
    const result = await db.query(
      `SELECT id, name, speed_up, speed_down, price, quota_gb,
              validity_days, validity_hours, validity_minutes
       FROM service_plans
       WHERE tenant_id = $1 AND is_active = true AND plan_type = 'hotspot'
         AND price > 0 AND price = TRUNC(price)
       ORDER BY price ASC, name ASC`,
      [tenantId],
    );
    res.json({
      router: { name: routerName },
      plans: result.rows.map((plan) => ({
        ...plan,
        price: Number(plan.price),
        quota_gb: plan.quota_gb === null ? null : Number(plan.quota_gb),
        validity_days: Number(plan.validity_days),
        validity_hours: Number(plan.validity_hours || 0),
        validity_minutes: Number(plan.validity_minutes || 0),
        validity_label: require("../services/validity").label(plan),
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/public/policy - Non-sensitive policy values for customer portals
router.get("/policy", async (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  try {
    const db = getDb();
    const result = await db.query(
      "SELECT key, value FROM settings WHERE key = ANY($1)",
      [["fup_warning_threshold", "fup_critical_threshold", "pppoe_trial_days", "expiry_reminder_hours", "portal_font", "portal_theme", "portal_terms_enabled", "portal_terms_text"]],
    );
    const values = Object.fromEntries(result.rows.map((row) => [row.key, row.value]));
    res.json({
      fup_warning_threshold: Number(values.fup_warning_threshold) || 80,
      fup_critical_threshold: Number(values.fup_critical_threshold) || 95,
      pppoe_trial_days: Number(values.pppoe_trial_days) || 0,
      expiry_reminder_hours: values.expiry_reminder_hours || "72,24,4",
      portal_font: values.portal_font || "Inter",
      portal_theme: values.portal_theme || "aurora",
      portal_terms_enabled: String(values.portal_terms_enabled) === "true",
      portal_terms_text: values.portal_terms_text || "",
    });
  } catch (e) {
    res.json({
      fup_warning_threshold: 80,
      fup_critical_threshold: 95,
      pppoe_trial_days: 0,
      expiry_reminder_hours: "72,24,4",
      portal_font: "Inter",
      portal_theme: "aurora",
      portal_terms_enabled: false,
      portal_terms_text: "",
    });
  }
});

// GET /api/public/tenant-branding - Public tenant branding for login page
router.get("/tenant-branding", async (req, res) => {
  try {
    const db = getDb();
    let tenant = null;

    // 1. Try by slug query param
    if (req.query.slug) {
      const result = await db.query(
        "SELECT * FROM tenants WHERE slug = $1 AND is_active = true",
        [req.query.slug],
      );
      tenant = result.rows[0];
    }

    // 2. Try by domain (from host header)
    if (!tenant && req.headers.host) {
      const hostname = req.headers.host.split(":")[0];
      const result = await db.query(
        "SELECT * FROM tenants WHERE domain = $1 AND is_active = true",
        [hostname],
      );
      tenant = result.rows[0];
    }

    // 3. Fall back to default tenant
    if (!tenant) {
      const result = await db.query(
        "SELECT * FROM tenants WHERE id = $1 AND is_active = true",
        [DEFAULT_TENANT_ID],
      );
      tenant = result.rows[0];
    }

    // 4. Hardcoded fallback
    if (!tenant) {
      return res.json({
        company_name: "MikroTik Billing",
        logo_url: null,
        primary_color: "#3b82f6",
        secondary_color: "#1e293b",
        accent_color: "#f59e0b",
        is_default: true,
      });
    }

    res.json({
      id: tenant.id,
      slug: tenant.slug,
      company_name: tenant.company_name || tenant.name,
      logo_url: tenant.logo_url || null,
      primary_color: tenant.primary_color || "#3b82f6",
      secondary_color: tenant.secondary_color || "#1e293b",
      accent_color: tenant.accent_color || "#f59e0b",
      is_default: tenant.id === DEFAULT_TENANT_ID,
    });
  } catch (e) {
    res.json({
      company_name: "MikroTik Billing",
      logo_url: null,
      primary_color: "#3b82f6",
      secondary_color: "#1e293b",
      accent_color: "#f59e0b",
      is_default: true,
    });
  }
});

// GET /api/public/plans - List active plans for self-registration
router.get("/plans", async (req, res) => {
  try {
    const billing = require("../services/billingData");
    const tenantId = req.tenantId || DEFAULT_TENANT_ID;
    const allPlans = await billing.listPlans();
    const plans = allPlans
      .filter((p) => p.status !== "archived" && (!p.tenant_id || p.tenant_id === tenantId))
      .map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        price: p.price,
        speed: p.speed,
        data_cap: p.data_cap,
        duration_days: p.validity_days ?? p.duration_days ?? 30,
        validity_hours: p.validity_hours || 0,
        validity_minutes: p.validity_minutes || 0,
        validity_label: require("../services/validity").label(p),
        connection_type: p.connection_type || "pppoe",
      }));
    res.json(plans);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/public/register - Register new customer
router.post("/register", publicRegistrationLimiter, async (req, res) => {
  try {
    const { name, phone, email, pin, plan_id } = req.body;
    if (!name || !phone || !pin || !plan_id) {
      return res
        .status(400)
        .json({ error: "Name, phone, PIN, and plan are required" });
    }
    if (!/^\d{4,8}$/.test(String(pin))) {
      return res.status(400).json({ error: "PIN must be 4-8 digits" });
    }

    const billing = require("../services/billingData");
    const tenantId = req.tenantId || DEFAULT_TENANT_ID;
    if (tenantId !== DEFAULT_TENANT_ID) {
      const platform = require("../services/tenantBillingService");
      const status = await platform.getStatus(tenantId);
      if (status.is_read_only) {
        return res.status(403).json({
          error: "This ISP's platform account is suspended. Ask the owner to renew.",
          code: "TENANT_READ_ONLY",
        });
      }
      if (status.needs_upgrade) {
        return res.status(402).json({
          error: `${status.upgrade_reason}. Upgrade to Pro to add more clients.`,
          code: "TENANT_UPGRADE_REQUIRED",
        });
      }
    }
    const plan = await billing.getPlanById(plan_id);
    if (!plan || (plan.tenant_id && plan.tenant_id !== tenantId)) {
      return res.status(404).json({ error: "Plan not found" });
    }

    const bcrypt = require("bcryptjs");
    const pinHash = await bcrypt.hash(pin, 10);

    const customer = await billing.createCustomer({
      tenant_id: tenantId,
      name,
      phone,
      email: email || "",
      address: "",
      status: "active",
      created_at: new Date().toISOString(),
    });

    const sub = await billing.createSubscription({
      tenant_id: tenantId,
      customer_id: customer.id,
      plan_id: plan.id,
      status: "pending",
      start_date: new Date().toISOString(),
      auto_renew: true,
    });

    const planPrice = Number(plan.price) || 0;
    const planTax = Math.round(planPrice * 0.16 * 100) / 100;

    const invoice = await billing.createInvoice({
      tenant_id: tenantId,
      customer_id: customer.id,
      subscription_id: sub.id,
      amount: planPrice,
      tax: planTax,
      total: planPrice + planTax,
      status: "unpaid",
      due_date: new Date(Date.now() + 7 * 86400000).toISOString(),
      description: `${plan.name} - ${plan.description || "Internet Service"}`,
      created_at: new Date().toISOString(),
    });

    if (!global.dbAvailable) {
      const store = getDb()._getStore ? getDb()._getStore() : {};
      if (store.customers) {
        const c = store.customers.find((c) => c.id === customer.id);
        if (c) {c.portal_pin_hash = pinHash;}
      }
    } else {
      try {
        await getDb().query(
          `UPDATE customers SET portal_pin_hash = $1 WHERE id = $2`,
          [pinHash, customer.id],
        );
      } catch (dbErr) {
        // portal_pin_hash column might not exist yet
      }
    }

    res.status(201).json({
      success: true,
      customer: { id: customer.id, name: customer.name, phone: customer.phone },
      subscription: { id: sub.id, plan_id: plan.id, status: sub.status },
      invoice: {
        id: invoice.id,
        amount: invoice.amount,
        status: invoice.status,
      },
      plan: { name: plan.name, price: plan.price },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/public/confirm-payment - Activate only after a verified provider payment exists.
// The M-Pesa callback (server-to-server) creates the payments row with the
// provider transaction ID as its reference. A client-supplied code alone can
// never mark an invoice paid.
router.post("/confirm-payment", publicPaymentConfirmLimiter, async (req, res) => {
  try {
    const { invoice_id, mpesa_code } = req.body;
    if (!invoice_id || !mpesa_code) {
      return res.status(400).json({
        error: "Invoice ID and M-Pesa confirmation code are required",
      });
    }

    const code = String(mpesa_code).trim().toUpperCase();
    if (!/^[A-Z0-9]{6,40}$/.test(code)) {
      return res.status(400).json({ error: "Invalid M-Pesa confirmation code" });
    }

    if (!global.dbAvailable) {
      return res.status(503).json({
        error: "Payment confirmation requires persistent storage",
      });
    }

    const billing = require("../services/billingData");
    const tenantId = req.tenantId || DEFAULT_TENANT_ID;
    const invoice = await billing.getInvoiceById(invoice_id);
    if (!invoice || (invoice.tenant_id && invoice.tenant_id !== tenantId)) {
      return res.status(404).json({ error: "Invoice not found" });
    }

    const payment = await global.db.query(
      `SELECT id, amount FROM payments
       WHERE invoice_id = $1 AND UPPER(TRIM(reference)) = $2 AND amount > 0
         AND (tenant_id = $3 OR tenant_id IS NULL)
       LIMIT 1`,
      [invoice_id, code, tenantId],
    );
    if (!payment.rows.length) {
      return res.status(402).json({
        error: "No verified payment found for that code. Payment will activate service automatically once confirmed.",
      });
    }

    const verifiedPayment = await billing.getPaymentById(payment.rows[0].id);
    const autoProvision = require("../services/autoProvision");
    await autoProvision.autoProvisionOnPayment({
      ...verifiedPayment,
      customer_id: verifiedPayment?.customer_id || invoice.customer_id,
    }).catch((error) => console.error("Auto-provision failed:", error.message));

    if (invoice.status !== "paid") {
      await billing.updateInvoice(invoice_id, { status: "paid" });
    }

    let sub = invoice.subscription_id
      ? await billing.getSubscriptionById(invoice.subscription_id)
      : null;
    if (sub && sub.status !== "active") {
      await billing.updateSubscription(sub.id, {
        status: "active",
        activated_at: new Date().toISOString(),
      });
    }

    const customer = sub
      ? await billing.getCustomerById(sub.customer_id)
      : null;
    const plan = sub && sub.plan_id
      ? await billing.getPlanById(sub.plan_id)
      : null;

    // Never invent credentials. Only return the real PPPoE credentials that
    // were provisioned on the subscription (and therefore in RADIUS).
    const credentials = sub?.pppoe_username && sub?.pppoe_password
      ? {
          username: sub.pppoe_username,
          password: sub.pppoe_password,
          plan_name: plan?.name || "",
          speed: plan?.speed || "",
        }
      : null;

    res.json({
      success: true,
      message: credentials
        ? "Payment confirmed. Your service is now active!"
        : "Payment confirmed. Your account is active; your service credentials will be provided by the operator.",
      credentials,
      customer: customer ? { id: customer.id, name: customer.name } : null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── TENANT SIGNUP (ISP owners, not hotspot customers) ───
// Creates a new tenant, its first admin, and a 5-day platform trial.
router.post(
  "/tenant-register",
  publicRegistrationLimiter,
  async (req, res) => {
    try {
      const { company, name, email, phone, password } = req.body || {};
      if (!company || !name || !email || !password) {
        return res.status(400).json({
          error: "Company, your name, email and password are required",
        });
      }
      if (!/^\S+@\S+\.\S+$/.test(String(email))) {
        return res.status(400).json({ error: "Invalid email address" });
      }
      if (String(password).length < 12) {
        return res
          .status(400)
          .json({ error: "Password must be at least 12 characters" });
      }

      const bcrypt = require("bcryptjs");
      const { withSystemTenant } = require("../db/tenantScope");
      const tenantBilling = require("../services/tenantBillingService");
      const emailOtp = require("../services/emailOtpService");
      const { v4: uuidv4 } = require("uuid");
      if (!emailOtp.emailConfigured()) {
        return res.status(503).json({
          error:
            "Email verification is not configured on this server. Contact the administrator.",
        });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const slugBase = String(company)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "isp";
      const slug = `${slugBase}-${uuidv4().slice(0, 6)}`;

      const result = await withSystemTenant(async () => {
        const db = getDb();
        const existing = await db.query(
          "SELECT id FROM users WHERE email = $1",
          [cleanEmail],
        );
        if (existing.rows.length > 0) {
          return { conflict: true };
        }
        const tenantId = uuidv4();
        const userId = uuidv4();
        const hash = await bcrypt.hash(password, 12);
        await db.query(
          `INSERT INTO tenants (id, name, slug, company_name, email, phone, max_customers, max_routers)
           VALUES ($1,$2,$3,$4,$5,$6,0,0)`,
          [
            tenantId,
            String(company).trim().slice(0, 255),
            slug,
            String(company).trim().slice(0, 255),
            cleanEmail,
            String(phone || "").trim().slice(0, 50),
          ],
        );
        await db.query(
          `INSERT INTO users (id, email, password_hash, name, role, tenant_id, email_verified, created_at)
           VALUES ($1,$2,$3,$4,'admin',$5,false,NOW())`,
          [userId, cleanEmail, hash, String(name).trim().slice(0, 255), tenantId],
        );
        await tenantBilling.ensureSubscription(tenantId);
        return { tenant_id: tenantId };
      });

      if (result.conflict) {
        return res
          .status(409)
          .json({ error: "An account with this email already exists" });
      }
      await emailOtp.issueOtp(cleanEmail, name);
      res.status(201).json({
        requires_verification: true,
        email: cleanEmail,
        message: `We sent a 6-digit verification code to ${cleanEmail}. It expires in 10 minutes.`,
        expires_in_minutes: emailOtp.OTP_MINUTES,
      });
    } catch (e) {
      console.error("Tenant registration error:", e.message);
      res.status(500).json({ error: "Could not create your billing account" });
    }
  },
);

// ─── VERIFY EMAIL OTP ───
// Called after /tenant-register. Only then is a session token issued.
router.post("/verify-email", publicRegistrationLimiter, async (req, res) => {
  try {
    const { email, code } = req.body || {};
    if (!email || !code) {
      return res.status(400).json({ error: "Email and code are required" });
    }
    const check = await require("../services/emailOtpService").verifyOtp(
      email,
      code,
    );
    if (!check.valid) {
      return res.status(400).json({ error: check.reason });
    }

    const jwt = require("jsonwebtoken");
    const { JWT_SECRET } = require("../middleware/auth");
    const { withSystemTenant } = require("../db/tenantScope");
    const tenantBilling = require("../services/tenantBillingService");
    const cleanEmail = String(email).trim().toLowerCase();

    const result = await withSystemTenant(async () => {
      const userResult = await getDb().query(
        "SELECT id, email, name, role, tenant_id, email_verified FROM users WHERE email = $1",
        [cleanEmail],
      );
      const user = userResult.rows[0];
      if (!user) {
        return { missing: true };
      }
      const token = jwt.sign(
        {
          id: user.id,
          email: user.email,
          role: user.role,
          tenant_id: user.tenant_id,
        },
        JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES || "7d" },
      );
      return {
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          tenant_id: user.tenant_id,
        },
        trial_days: tenantBilling.config().trialDays,
      };
    });

    if (result.missing) {
      return res.status(404).json({ error: "Account not found" });
    }
    res.json(result);
  } catch (e) {
    console.error("Email verification error:", e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ─── RESEND OTP ───
router.post("/resend-otp", publicRegistrationLimiter, async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }
    const emailOtp = require("../services/emailOtpService");
    const state = await emailOtp.userExistsUnverified(email);
    if (!state.exists || !state.unverified) {
      return res
        .status(400)
        .json({ error: "Account not found or already verified" });
    }
    await emailOtp.issueOtp(email);
    res.json({ success: true, message: "A new code has been sent" });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

module.exports = router;
