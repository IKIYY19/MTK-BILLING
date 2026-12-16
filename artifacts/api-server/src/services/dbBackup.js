/**
 * Full PostgreSQL logical backup, stored alongside router config backups.
 */
const { execFile } = require("child_process");
const { promisify } = require("util");
const { v4: uuidv4 } = require("uuid");

const execFileAsync = promisify(execFile);
const LABEL = "PostgreSQL database backup";

async function runDatabaseBackup() {
  if (!global.dbAvailable || !global.db) {
    throw new Error("PostgreSQL storage unavailable");
  }
  const args = [
    "-h", process.env.DB_HOST || "postgres",
    "-p", String(process.env.DB_PORT || 5432),
    "-U", process.env.DB_USER || "postgres",
    "-d", process.env.DB_NAME || "mikrotik_config_builder",
    "--no-owner", "--no-privileges",
    // Backups live in this DB — including them would grow each dump forever.
    "--exclude-table=public.backups",
  ];
  const { stdout } = await execFileAsync("pg_dump", args, {
    env: { ...process.env, PGPASSWORD: process.env.DB_PASSWORD || "" },
    maxBuffer: 512 * 1024 * 1024,
    timeout: 300000,
  });
  if (!stdout || !stdout.includes("CREATE TABLE")) {
    throw new Error("pg_dump produced an empty or invalid dump");
  }

  const result = await global.db.query(
    `INSERT INTO backups (id, schedule_id, device_name, ip_address, config_content, file_size, status, error, created_at)
     VALUES ($1, NULL, $2, $3, $4, $5, 'success', NULL, NOW()) RETURNING *`,
    [uuidv4(), LABEL, process.env.DB_HOST || "postgres",
     stdout, Buffer.byteLength(stdout, "utf8")],
  );

  await global.db.query(
    `DELETE FROM backups WHERE device_name = $1 AND id NOT IN (
       SELECT id FROM backups WHERE device_name = $1 ORDER BY created_at DESC LIMIT 7
     )`,
    [LABEL],
  );
  return result.rows[0];
}

module.exports = { runDatabaseBackup, LABEL };
