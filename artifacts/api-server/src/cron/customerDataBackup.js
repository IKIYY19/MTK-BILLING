/**
 * Daily backup of all customer-facing data (accounts, subscriptions,
 * invoices, payments and credit ledger) into the backups table.
 * Keeps the last 7 snapshots, matching the database backup retention.
 */
const logger = require("../utils/logger");
const { v4: uuidv4 } = require("uuid");

const LABEL = "Customer data backup";
const TABLES = [
  "customers", "subscriptions", "invoices", "payments",
  "customer_credits", "customer_credit_transactions",
  "payment_sessions",
];

let started = false;
let busy = false;

async function runCustomerBackup() {
  if (busy || !global.dbAvailable || !global.db) {
    throw new Error("PostgreSQL storage unavailable");
  }
  busy = true;
  try {
    const data = {};
    for (const table of TABLES) {
      const result = await global.db.query(`SELECT * FROM ${table}`);
      data[table] = result.rows;
    }
    const content = JSON.stringify({ exported_at: new Date().toISOString(), data });
    const result = await global.db.query(
      `INSERT INTO backups (id, schedule_id, device_name, ip_address, config_content, file_size, status, error, created_at)
       VALUES ($1, NULL, $2, $3, $4, $5, 'success', NULL, NOW()) RETURNING id, file_size, created_at`,
      [uuidv4(), LABEL, "customer-data", content, Buffer.byteLength(content, "utf8")],
    );
    await global.db.query(
      `DELETE FROM backups WHERE device_name = $1 AND id NOT IN (
         SELECT id FROM backups WHERE device_name = $1 ORDER BY created_at DESC LIMIT 7
       )`,
      [LABEL],
    );
    logger.info("[CustomerBackup] Completed", { size: result.rows[0].file_size });
    return result.rows[0];
  } finally {
    busy = false;
  }
}

function startCron() {
  if (started) {
    return false;
  }
  started = true;
  setTimeout(() => runCustomerBackup().catch((e) =>
    logger.warn("[CustomerBackup] initial backup failed", { error: e.message })), 90_000).unref?.();
  setInterval(() => runCustomerBackup().catch((e) =>
    logger.warn("[CustomerBackup] backup failed", { error: e.message })), 24 * 60 * 60 * 1000).unref?.();
  logger.info("[CustomerBackup] Scheduler enabled (daily)");
  return true;
}

module.exports = { runCustomerBackup, startCron, LABEL };
