/**
 * Settings API Routes
 * Stores application-wide settings
 */

const express = require("express");
const path = require("path");
const fs = require("fs");
const { getDb } = require("../db");
const router = express.Router();
const slack = require("../services/slackNotifier");
const cgnatTunnelService = require("../services/cgnatTunnelService");
const { requireRole, ROLES } = require("../middleware/auth");
const { assertSafeExternalUrl } = require("../utils/urlSafety");

const adminOnly = requireRole(ROLES.ADMIN);

// Real changelog. Version/date entries are written to updates.json at the
// repository root whenever a meaningful change ships.
router.get("/updates", (req, res) => {
  const candidates = [
    path.join(__dirname, "../../../../updates.json"),
    path.join(process.cwd(), "updates.json"),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        return res.json(JSON.parse(fs.readFileSync(file, "utf8")));
      }
    } catch (error) {
      return res.status(500).json({ error: "Could not read updates manifest" });
    }
  }
  res.json({ product: "", current_version: "", entries: [] });
});

const URL_SETTING_KEYS = new Set(["slack_webhook_url", "wg_server_endpoint"]);
const SENSITIVE_SETTING = /secret|password|passkey|token|private_key|api_key|webhook|wireguard_settings|client_secret|credential/i;

function redactSettings(settings) {
  const result = {};
  for (const [key, value] of Object.entries(settings || {})) {
    result[key] = SENSITIVE_SETTING.test(key) && value ? "***" : value;
  }
  return result;
}

// Helper to get setting value from database
async function getSetting(key, defaultValue = "") {
  if (!getDb()) {
    // Fallback to in-memory if database not available
    return defaultValue;
  }
  try {
    const result = await getDb().query(
      "SELECT value FROM settings WHERE key = $1",
      [key],
    );
    return result.rows[0]?.value || defaultValue;
  } catch (error) {
    console.error(`Error getting setting ${key}:`, error);
    return defaultValue;
  }
}

// Helper to set setting value in database
async function setSetting(key, value) {
  if (!getDb()) {
    return false;
  }
  try {
    await getDb().query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
      [key, value],
    );
    return true;
  } catch (error) {
    console.error(`Error setting ${key}:`, error);
    return false;
  }
}

// Helper to get all settings as object
async function getAllSettings() {
  if (!getDb()) {
    // Fallback to default values
    return {
      company_name: "",
      company_logo: "",
      contact_email: "",
      contact_phone: "",
      support_phone: "",
      mpesa_paybill: "",
      address: "",
      city: "",
      country: "",
      timezone: "Africa/Nairobi",
      currency: "KES",
      currency_symbol: "KES",
      date_format: "DD/MM/YYYY",
      invoice_prefix: "INV-",
      invoice_start_number: "1001",
      payment_terms: "14",
      tax_rate: "16",
      primary_color: "#3b82f6",
      secondary_color: "#1e293b",
      branding_title: "",
      slack_webhook_url: "",
    };
  }

  const defaults = {
    company_name: "",
    company_logo: "",
    contact_email: "",
    contact_phone: "",
    address: "",
    city: "",
    country: "",
    timezone: "Africa/Nairobi",
    currency: "KES",
    currency_symbol: "KES",
    date_format: "DD/MM/YYYY",
    invoice_prefix: "INV-",
    invoice_start_number: "1001",
    payment_terms: "14",
    tax_rate: "16",
    primary_color: "#3b82f6",
    secondary_color: "#1e293b",
    branding_title: "",
    slack_webhook_url: "",
  };

  try {
    const result = await getDb().query("SELECT key, value FROM settings");
    const settings = { ...defaults };
    result.rows.forEach((row) => {
      settings[row.key] = row.value;
    });
    return settings;
  } catch (error) {
    console.error("Error getting all settings:", error);
    return defaults;
  }
}

// In-memory settings store (fallback when database not available)
const settingsStore = {
  company_name: "",
  company_logo: "",
  contact_email: "",
  contact_phone: "",
  support_phone: "",
  mpesa_paybill: "",
  address: "",
  city: "",
  country: "",
  timezone: "Africa/Nairobi",
  currency: "KES",
  currency_symbol: "KES",
  date_format: "DD/MM/YYYY",
  invoice_prefix: "INV-",
  invoice_start_number: "1001",
  payment_terms: "14",
  tax_rate: "16",
  primary_color: "#3b82f6",
  secondary_color: "#1e293b",
  branding_title: "",
  slack_webhook_url: "",
};

// WireGuard settings store
const wireguardStore = {
  enabled: false,
  server_port: "51820",
  server_private_key: "",
  server_public_key: "",
  server_address: "10.0.0.1",
  server_dns: "1.1.1.1",
  peers: [],
};

// Default permissions (can be overridden via API)
const permissionsStore = {
  admin: ["*"],
  staff: [
    "billing:read",
    "billing:write",
    "customers:read",
    "customers:write",
    "reports:read",
  ],
  technician: ["network:read", "network:write", "monitoring:read"],
  reseller: [
    "customers:read",
    "customers:write",
    "billing:read",
    "invoices:write",
  ],
  customer: ["own:read", "billing:read", "tickets:write"],
};

// Feature access by role
const featureAccessStore = {
  admin: [
    "dashboard",
    "integrations",
    "settings",
    "billing",
    "customers",
    "plans",
    "subscriptions",
    "invoices",
    "payments",
    "wallet",
    "sms",
    "whatsapp",
    "network-map",
    "monitoring",
    "agents",
    "auto-suspend",
    "reports",
    "analytics",
    "pppoe",
    "hotspot",
    "vouchers",
    "network-services",
    "ipam",
    "olt",
    "radius",
    "tickets",
    "captive-portal",
    "bandwidth",
    "resellers",
    "backups",
    "inventory",
    "users",
    "audit-logs",
  ],
  staff: [
    "dashboard",
    "billing",
    "customers",
    "plans",
    "subscriptions",
    "invoices",
    "payments",
    "wallet",
    "sms",
    "whatsapp",
    "network-map",
    "monitoring",
    "reports",
    "analytics",
    "pppoe",
    "hotspot",
    "vouchers",
    "tickets",
  ],
  technician: [
    "dashboard",
    "monitoring",
    "bandwidth",
    "load-balancing",
    "network-map",
  ],
  reseller: [
    "dashboard",
    "billing",
    "customers",
    "plans",
    "subscriptions",
    "invoices",
    "payments",
    "wallet",
    "network-map",
  ],
  customer: [],
};

// Payment gateway settings
const paymentGatewayStore = {
  mpesa: {
    enabled: false,
    consumer_key: "",
    consumer_secret: "",
    passkey: "",
    shortcode: "",
    environment: "",
  },
  stripe: {
    enabled: false,
    publishable_key: "",
    secret_key: "",
    webhook_secret: "",
  },
  paypal: {
    enabled: false,
    client_id: "",
    client_secret: "",
    mode: "",
  },
};

// Bank paybill settings - Kenyan banks
const bankPaybillStore = {
  enabled: false,
  banks: [],
};

// Get settings
router.get("/", async (req, res) => {
  const settings = await getAllSettings();
  res.json(req.user?.role === ROLES.ADMIN ? settings : redactSettings(settings));
});

// Update settings
router.put("/", adminOnly, async (req, res) => {
  const settings = req.body;

  try {
    if (settings.slack_webhook_url) {
      await assertSafeExternalUrl(settings.slack_webhook_url, "Slack webhook URL");
    }
    if (settings.wg_server_endpoint) {
      await assertSafeExternalUrl(settings.wg_server_endpoint, "WireGuard server endpoint");
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  // Configure Slack webhook URL if provided
  if (settings.slack_webhook_url !== undefined) {
    slack.configure(settings.slack_webhook_url);
  }
  if (settings.wg_server_endpoint !== undefined) {
    cgnatTunnelService.setServerEndpointOverride(settings.wg_server_endpoint);
  }

  if (!getDb()) {
    // Fallback to in-memory if database not available
    Object.assign(settingsStore, settings);
    res.json(settingsStore);
    return;
  }

  try {
    // Save each setting to the database
    for (const [key, value] of Object.entries(settings)) {
      await setSetting(key, value);
    }

    const updatedSettings = await getAllSettings();
    res.json(updatedSettings);
  } catch (error) {
    console.error("Error updating settings:", error);
    res.status(500).json({ error: "Failed to update settings" });
  }
});

// Set a single setting key
router.post("/", adminOnly, async (req, res) => {
  const { key, value } = req.body;
  if (!key) {
    return res.status(400).json({ error: "Key is required" });
  }

  if (URL_SETTING_KEYS.has(key) && value) {
    try {
      await assertSafeExternalUrl(value, key);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }

  try {
    await setSetting(key, value);
    res.json({ success: true, key, value });
  } catch (error) {
    console.error("Error setting value:", error);
    res.status(500).json({ error: "Failed to set value" });
  }
});

const REMOVED_FEATURES = ["topology", "router-linking", "devices", "templates", "mikrotik-api"];
// Get permissions
router.get("/permissions", (req, res) => { const cleaned = {}; for (const [role, features] of Object.entries(featureAccessStore)) { cleaned[role] = features.filter(f => !REMOVED_FEATURES.includes(f)); } res.json(cleaned);
});

// Update permissions
router.put("/permissions", adminOnly, (req, res) => {
  Object.assign(featureAccessStore, req.body); for (const [role, features] of Object.entries(featureAccessStore)) { featureAccessStore[role] = features.filter(f => !REMOVED_FEATURES.includes(f)); }
  require('../services/opsAlertService').recordPermissionChange(req).catch(() => {});
  res.json(featureAccessStore);
});

// Get payment gateway settings
router.get("/payment-gateways", adminOnly, (req, res) => {
  res.json(paymentGatewayStore);
});

// Update payment gateway settings
router.put("/payment-gateways", adminOnly, (req, res) => {
  Object.assign(paymentGatewayStore, req.body);
  res.json(paymentGatewayStore);
});

// Get bank paybill settings
router.get("/bank-paybills", (req, res) => {
  res.json(bankPaybillStore);
});

// Update bank paybill settings
router.put("/bank-paybills", adminOnly, (req, res) => {
  Object.assign(bankPaybillStore, req.body);
  res.json(bankPaybillStore);
});

// Generate a real WireGuard (Curve25519/X25519) key pair
router.post("/wireguard/generate-keys", adminOnly, (req, res) => {
  try {
    const cgnatTunnelService = require("../services/cgnatTunnelService");
    const pair = cgnatTunnelService.generateKeyPair();
    if (!pair?.privateKey || !pair?.publicKey) {
      return res.status(500).json({ error: "Key generation failed" });
    }
    res.json({ private_key: pair.privateKey, public_key: pair.publicKey });
  } catch (error) {
    console.error("WireGuard key generation error:", error);
    res.status(500).json({ error: error.message });
  }
});

// Get WireGuard settings
router.get("/wireguard", adminOnly, async (req, res) => {
  try {
    const stored = await getSetting("wireguard_settings", "");
    if (stored) {
      const parsed = JSON.parse(stored);
      wireguardStore.enabled = parsed.enabled ?? wireguardStore.enabled;
      wireguardStore.server_port = parsed.server_port ?? wireguardStore.server_port;
      wireguardStore.server_private_key = parsed.server_private_key ?? "";
      wireguardStore.server_public_key = parsed.server_public_key ?? "";
      wireguardStore.server_address = parsed.server_address ?? wireguardStore.server_address;
      wireguardStore.server_dns = parsed.server_dns ?? wireguardStore.server_dns;
      wireguardStore.peers = Array.isArray(parsed.peers) ? parsed.peers : [];
    }
    // Generate a real server keypair on first run if none exists
    if (!wireguardStore.server_private_key || !wireguardStore.server_public_key) {
      const cgnatTunnelService = require("../services/cgnatTunnelService");
      const pair = cgnatTunnelService.generateKeyPair();
      wireguardStore.server_private_key = pair.privateKey;
      wireguardStore.server_public_key = pair.publicKey;
      await setSetting("wireguard_settings", JSON.stringify({
        enabled: wireguardStore.enabled,
        server_port: wireguardStore.server_port,
        server_private_key: wireguardStore.server_private_key,
        server_public_key: wireguardStore.server_public_key,
        server_address: wireguardStore.server_address,
        server_dns: wireguardStore.server_dns,
        peers: wireguardStore.peers,
      }));
    }
    res.json(wireguardStore);
  } catch (error) {
    res.json(wireguardStore);
  }
});

// Persist the current WireGuard store to the database
async function persistWireguard() {
  await setSetting("wireguard_settings", JSON.stringify({
    enabled: wireguardStore.enabled,
    server_port: wireguardStore.server_port,
    server_private_key: wireguardStore.server_private_key,
    server_public_key: wireguardStore.server_public_key,
    server_address: wireguardStore.server_address,
    server_dns: wireguardStore.server_dns,
    peers: wireguardStore.peers,
  }));
}

// Update WireGuard settings
router.put("/wireguard", adminOnly, async (req, res) => {
  Object.assign(wireguardStore, req.body);
  await persistWireguard();
  res.json(wireguardStore);
});

// Add WireGuard peer
router.post("/wireguard/peers", adminOnly, async (req, res) => {
  const { name, public_key, allowed_ips, preshared_key, private_key } = req.body;
  const peer = {
    id: Date.now().toString(),
    name,
    public_key,
    private_key: private_key || "",
    allowed_ips,
    preshared_key,
    enabled: true,
    created_at: new Date().toISOString(),
  };
  wireguardStore.peers.push(peer);
  await persistWireguard();
  res.json(peer);
});

// Update WireGuard peer
router.put("/wireguard/peers/:id", adminOnly, async (req, res) => {
  const { id } = req.params;
  const peerIndex = wireguardStore.peers.findIndex((p) => p.id === id);
  if (peerIndex === -1) {
    return res.status(404).json({ error: "Peer not found" });
  }
  Object.assign(wireguardStore.peers[peerIndex], req.body);
  await persistWireguard();
  res.json(wireguardStore.peers[peerIndex]);
});

// Delete WireGuard peer
router.delete("/wireguard/peers/:id", adminOnly, async (req, res) => {
  const { id } = req.params;
  wireguardStore.peers = wireguardStore.peers.filter((p) => p.id !== id);
  await persistWireguard();
  res.json({ success: true });
});

// Generate WireGuard client config
router.post("/wireguard/config/:id", adminOnly, (req, res) => {
  const { id } = req.params;
  const peer = wireguardStore.peers.find((p) => p.id === id);
  if (!peer) {
    return res.status(404).json({ error: "Peer not found" });
  }

  const config = `[Interface]
PrivateKey = ${peer.private_key || "YOUR_PRIVATE_KEY"}
Address = ${peer.allowed_ips}
DNS = ${wireguardStore.server_dns}

[Peer]
PublicKey = ${wireguardStore.server_public_key}
Endpoint = ${req.body.endpoint || "YOUR_SERVER_IP:51820"}
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25`;

  res.json({ config });
});

// Notification settings store
const notificationSettingsStore = [
  {
    notification_type: "invoice_due",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
  {
    notification_type: "invoice_overdue",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
  {
    notification_type: "payment_received",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
  {
    notification_type: "subscription_activated",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
  {
    notification_type: "subscription_suspended",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
  {
    notification_type: "low_balance",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
  {
    notification_type: "router_offline",
    enabled: true,
    email_enabled: false,
    sms_enabled: false,
    webhook_enabled: false,
    webhook_url: "",
    email_recipients: "",
    sms_recipients: "",
  },
];

// Get notification settings
router.get("/notifications", adminOnly, async (req, res) => {
  if (!getDb()) {
    res.json(notificationSettingsStore);
    return;
  }

  try {
    const result = await getDb().query(
      "SELECT * FROM notification_settings ORDER BY notification_type",
    );
    if (result.rows.length === 0) {
      // Initialize with defaults if table is empty
      for (const setting of notificationSettingsStore) {
        await getDb().query(
          `INSERT INTO notification_settings (notification_type, enabled, email_enabled, sms_enabled, webhook_enabled, webhook_url, email_recipients, sms_recipients)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            setting.notification_type,
            setting.enabled,
            setting.email_enabled,
            setting.sms_enabled,
            setting.webhook_enabled,
            setting.webhook_url,
            setting.email_recipients,
            setting.sms_recipients,
          ],
        );
      }
      const initResult = await getDb().query(
        "SELECT * FROM notification_settings ORDER BY notification_type",
      );
      res.json(initResult.rows);
    } else {
      res.json(result.rows);
    }
  } catch (error) {
    console.error("Error getting notification settings:", error);
    res.status(500).json({ error: "Failed to get notification settings" });
  }
});

// Update notification settings
router.put("/notifications", adminOnly, async (req, res) => {
  const settings = req.body;

  if (Array.isArray(settings)) {
    for (const setting of settings) {
      if (!setting.webhook_url) {continue;}
      try {
        await assertSafeExternalUrl(setting.webhook_url, "Notification webhook URL");
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
    }
  }

  if (!getDb()) {
    // Update in-memory store
    for (const setting of settings) {
      const idx = notificationSettingsStore.findIndex(
        (s) => s.notification_type === setting.notification_type,
      );
      if (idx !== -1) {
        Object.assign(notificationSettingsStore[idx], setting);
      }
    }
    res.json(notificationSettingsStore);
    return;
  }

  try {
    for (const setting of settings) {
      await getDb().query(
        `INSERT INTO notification_settings (notification_type, enabled, email_enabled, sms_enabled, webhook_enabled, webhook_url, email_recipients, sms_recipients)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (notification_type) DO UPDATE SET
           enabled = $2, email_enabled = $3, sms_enabled = $4, webhook_enabled = $5,
           webhook_url = $6, email_recipients = $7, sms_recipients = $8, updated_at = CURRENT_TIMESTAMP`,
        [
          setting.notification_type,
          setting.enabled,
          setting.email_enabled,
          setting.sms_enabled,
          setting.webhook_enabled,
          setting.webhook_url,
          setting.email_recipients,
          setting.sms_recipients,
        ],
      );
    }
    const result = await getDb().query(
      "SELECT * FROM notification_settings ORDER BY notification_type",
    );
    res.json(result.rows);
  } catch (error) {
    console.error("Error updating notification settings:", error);
    res.status(500).json({ error: "Failed to update notification settings" });
  }
});

router.post("/ldap/test", adminOnly, async (req, res) => {
  try {
    const ldapAuth = require("../services/ldapAuth");
    const result = await ldapAuth.testConnection(true);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Send a test email through the configured SMTP provider (admin only).
router.post("/test-email", adminOnly, async (req, res) => {
  try {
    const { sendEmail } = require("../services/email");
    const to = String(req.body?.to || req.user?.email || "").trim();
    if (!to || !/^\S+@\S+\.\S+$/.test(to)) {
      return res.status(400).json({ error: "A valid recipient email is required" });
    }
    const sent = await sendEmail({
      to,
      subject: "Giraffe Billing email test",
      html: "<p>This is a test email from Giraffe Billing. If you received it, OTP delivery is working.</p>",
    });
    if (!sent) {
      return res.status(503).json({
        error: "Email could not be sent. Check EMAIL_FROM and SMTP_* settings.",
      });
    }
    res.json({ success: true, to });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Export the stores for use in other modules
module.exports = router;
module.exports.paymentGatewayStore = paymentGatewayStore;
module.exports.bankPaybillStore = bankPaybillStore;
module.exports.settingsStore = settingsStore;
module.exports.wireguardStore = wireguardStore;
module.exports.notificationSettingsStore = notificationSettingsStore;
