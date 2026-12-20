/**
 * Direct Telegram notification to the operator, independent of the
 * notification_channels configuration (which may not be set up).
 */
const axios = require("axios");

async function notify(text) {
  try {
    const db = global.dbAvailable ? global.db : require("../db/memory");
    const result = await db.query(
      "SELECT config_data FROM integrations WHERE service_name = 'telegram' AND is_active = true LIMIT 1",
    );
    if (!result.rows.length) {return false;}
    const { decryptObject } = require("../utils/encryption");
    const config = decryptObject(result.rows[0].config_data) || {};
    const token = config.bot_token || "";
    const chatId =
      process.env.TELEGRAM_ADMIN_CHAT_ID || config.chat_id || "709163548";
    if (!token || !chatId) {return false;}
    await axios.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text },
      { timeout: 8000 },
    );
    return true;
  } catch (error) {
    console.error("[TelegramDirect] failed:", error.message);
    return false;
  }
}

module.exports = { notify };
