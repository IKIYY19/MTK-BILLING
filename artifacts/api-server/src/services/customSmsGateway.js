/**
 * Generic HTTP SMS adapter.
 *
 * Any provider that can send SMS through an HTTP GET/POST call can be added
 * from Integrations Settings without writing a dedicated adapter. Each custom
 * gateway is an `integrations` row with service_name = custom_sms_*.
 */
const axios = require("axios");
const crypto = require("crypto");

function getDb() {
  return global.dbAvailable ? global.db : require("../db/memory");
}

function fill(template, values) {
  return String(template || "")
    .replace(/\{phone\}/g, values.phone)
    .replace(/\{message\}/g, values.message)
    .replace(/\{sender_id\}/g, values.sender_id)
    .replace(/\{api_key\}/g, values.api_key);
}

function authHeaders(config) {
  const headers = { "Content-Type": "application/json" };
  const type = config.auth_type || "none";
  if (type === "bearer" && config.api_key) {
    headers.Authorization = `Bearer ${config.api_key}`;
  } else if (type === "api_key_header" && config.api_key) {
    headers[config.auth_header || "X-API-Key"] = config.api_key;
  } else if (type === "basic" && config.username && config.api_key) {
    headers.Authorization =
      "Basic " + Buffer.from(`${config.username}:${config.api_key}`).toString("base64");
  }
  return headers;
}

async function listGateways() {
  const { decryptObject } = require("../utils/encryption");
  const result = await getDb().query(
    `SELECT * FROM integrations
     WHERE is_active = true AND service_name LIKE 'custom_sms_%'`,
  );
  return result.rows
    .map((row) => ({ ...row, config: decryptObject(row.config_data) || {} }))
    .filter((row) => row.config.api_url);
}

async function sendVia(gateway, phone, message) {
  const cfg = gateway.config;
  const values = {
    phone,
    message,
    sender_id: cfg.sender_id || "",
    api_key: cfg.api_key || "",
  };
  const url = fill(cfg.api_url, values);
  const headers = authHeaders(cfg);
  const method = String(cfg.method || "POST").toUpperCase();

  const options = { url, method, headers, timeout: Number(cfg.timeout) || 15000 };
  if (method === "POST") {
    let body = cfg.body_template;
    try {
      const parsed = JSON.parse(fill(body, values));
      options.data = parsed;
    } catch {
      options.data = fill(body, values);
    }
  }

  const response = await axios(options);
  const text = typeof response.data === "string" ? response.data : JSON.stringify(response.data || {});
  const statusOk = response.status >= 200 && response.status < 300;
  const indicator = cfg.success_indicator;
  const indicatorOk = !indicator || text.toLowerCase().includes(String(indicator).toLowerCase());
  return {
    success: statusOk && indicatorOk,
    provider: gateway.service_name,
    providerName: gateway.display_name || gateway.service_name,
    response: text.slice(0, 300),
  };
}

async function send(phone, message) {
  const gateways = await listGateways().catch(() => []);
  for (const gateway of gateways) {
    try {
      const result = await sendVia(gateway, phone, message);
      if (result.success) {
        return result;
      }
    } catch (error) {
      // Try the next configured gateway.
    }
  }
  return { success: false, message: "No custom SMS gateway succeeded" };
}

async function test(gateway) {
  const to = gateway.config.test_phone || "+254700000000";
  return sendVia(gateway, to, "Giraffe Networks SMS gateway test");
}

module.exports = { send, test, listGateways, sendVia };
