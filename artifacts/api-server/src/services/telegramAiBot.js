/**
 * Telegram bridge for the billing AI assistant.
 *
 * Uses getUpdates polling so it works behind NAT with no public HTTPS webhook.
 * Only chat ids listed in Integrations → AI Assistant (telegram_chat_ids) are
 * allowed to issue commands. Replies use the configured Telegram bot token.
 */

const logger = require("../utils/logger");
const { decryptObject, encryptObject } = require("../utils/encryption");

let timer = null;
let running = false;
let busy = false;
let offset = 0;
const histories = new Map();
const lastRequest = new Map();

function db() {
  return global.dbAvailable && global.db ? global.db : require("../db/memory");
}

async function loadConfig() {
  const result = await db().query(
    "SELECT service_name, config_data, is_active FROM integrations WHERE service_name IN ('telegram', 'ai_provider')",
  );
  const rows = result.rows.reduce((acc, row) => {
    acc[row.service_name] = { ...decryptObject(row.config_data), active: row.is_active };
    return acc;
  }, {});
  const telegram = rows.telegram || {};
  const ai = rows.ai_provider || {};
  const enabled =
    ai.telegram_enabled === true || ai.telegram_enabled === "true";
  const token = String(telegram.bot_token || "").trim();
  const allowed = String(ai.telegram_chat_ids || "")
    .split(/[,\s]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  return { enabled: enabled && Boolean(token), token, allowed, ai };
}

async function api(token, method, params = {}) {
  const url = new URL(`https://api.telegram.org/bot${token}/${method}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {url.searchParams.set(key, String(value));}
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    throw new Error(`Telegram ${method} failed: ${body.description || response.status}`);
  }
  return body.result;
}

async function sendReply(token, chatId, text) {
  const chunks = String(text || "").match(/[\s\S]{1,3900}/g) || ["No response."];
  for (const chunk of chunks) {
    await api(token, "sendMessage", {
      chat_id: chatId,
      text: chunk,
      disable_web_page_preview: true,
    });
  }
}

async function handleMessage(config, message) {
  const chatId = String(message.chat?.id || "");
  const text = String(message.text || "").trim();
  if (!chatId || !text) {return;}

  if (config.allowed.length === 0 && text.startsWith("/start")) {
    const result = await db().query(
      "SELECT id, config_data FROM integrations WHERE service_name = 'ai_provider'",
    );
    if (result.rows[0]) {
      const saved = decryptObject(result.rows[0].config_data) || {};
      saved.telegram_chat_ids = chatId;
      await db().query(
        "UPDATE integrations SET config_data = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
        [JSON.stringify(encryptObject(saved)), result.rows[0].id],
      );
    }
    config.allowed.push(chatId);
    await sendReply(
      config.token,
      chatId,
      "Approved. This chat can now command the billing assistant. Ask me anything.",
    );
    return;
  }

  if (!config.allowed.includes(chatId)) {
    await sendReply(config.token, chatId, "Not authorized. Ask the admin to add this chat id in Integrations → AI Assistant.");
    return;
  }

  const now = Date.now();
  if (now - (lastRequest.get(chatId) || 0) < 1500) {return;}
  lastRequest.set(chatId, now);

  if (text.startsWith("/start") || text.startsWith("/help")) {
    await sendReply(
      config.token,
      chatId,
      "Billing assistant ready. Ask me anything about customers, plans, payments, routers or network reachability. Destructive commands obey your explicit instructions.",
    );
    return;
  }

  const history = histories.get(chatId) || [];
  const aiService = require("./aiService");
  try {
    const admin = await db().query(
      "SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1",
    );
    const result = await aiService.chat({
      message: text,
      history,
      userId: admin.rows[0]?.id || null,
    });
    const nextHistory = [...history, { role: "user", content: text }];
    if (result.answer) {nextHistory.push({ role: "assistant", content: result.answer });}
    histories.set(chatId, nextHistory.slice(-8));
    await sendReply(config.token, chatId, result.answer);
  } catch (error) {
    logger.warn("Telegram AI request failed", { chatId, error: error.message });
    await sendReply(config.token, chatId, `Assistant error: ${error.message}`).catch(() => {});
  }
}

async function tick() {
  if (busy || !running) {return;}
  busy = true;
  try {
    const config = await loadConfig();
    if (!config.enabled) {return;}
    const updates = await api(config.token, "getUpdates", {
      offset: offset || undefined,
      timeout: 5,
      allowed_updates: JSON.stringify(["message"]),
    });
    for (const update of updates || []) {
      offset = Math.max(offset, update.update_id + 1);
      if (update.message) {await handleMessage(config, update.message);}
    }
  } catch (error) {
    logger.warn("Telegram AI polling error", { error: error.message });
  } finally {
    busy = false;
  }
}

function start() {
  if (running) {return;}
  running = true;
  tick();
  timer = setInterval(tick, 2000);
  timer.unref?.();
  logger.info("Telegram AI bridge started");
}

function stop() {
  running = false;
  if (timer) {clearInterval(timer);}
  timer = null;
}

module.exports = { start, stop };
