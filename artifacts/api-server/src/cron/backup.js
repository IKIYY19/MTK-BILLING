/**
 * Automated configuration backups.
 * Runs enabled backup schedules once a day at their configured time.
 */
const logger = require("../utils/logger");
const backupStore = require("../db/backupStore");

let started = false;
let busy = false;

function minutesUntil(dayTime) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(dayTime || "02:00"));
  const hour = match ? Number(match[1]) : 2;
  const minute = match ? Number(match[2]) : 0;
  const now = new Date();
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (target <= now) {target.setDate(target.getDate() + 1);}
  return target.getTime() - now.getTime();
}

function startCron() {
  if (started) {return false;}
  started = true;

  const runDue = async () => {
    if (busy || !global.dbAvailable) {return;}
    busy = true;
    try {
      const schedules = await backupStore.getAllSchedules();
      const enabled = (schedules || []).filter((s) => s.enabled);
      for (const schedule of enabled) {
        try {
          const result = await backupStore.runBackup(schedule.id);
          logger.info("[Backup] Scheduled run finished", {
            name: schedule.name,
            success: result.success,
          });
        } catch (error) {
          logger.error("[Backup] Scheduled run failed", {
            name: schedule.name,
            error: error.message,
          });
        }
      }
    } finally {
      busy = false;
    }
  };

  const runDatabase = async () => {
    if (busy || !global.dbAvailable) {return;}
    busy = true;
    try {
      const backup = await require("../services/dbBackup").runDatabaseBackup();
      logger.info("[Backup] Database backup finished", {
        size: backup.file_size,
      });
    } catch (error) {
      logger.error("[Backup] Database backup failed", { error: error.message });
    } finally {
      busy = false;
    }
  };

  setTimeout(runDue, 60_000).unref?.();
  setTimeout(runDatabase, 3 * 60_000).unref?.();
  setInterval(runDue, 24 * 60 * 60_000).unref?.();
  setInterval(runDatabase, 24 * 60 * 60_000).unref?.();
  logger.info("[Backup] Scheduler enabled (daily config + database backups)");
  return true;
}

module.exports = { startCron };
