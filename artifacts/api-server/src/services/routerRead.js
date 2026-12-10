/**
 * Fast, safe RouterOS reads for page-load endpoints.
 * Skips routers already known offline and caps every call at 4 seconds so a
 * dead router cannot stall a dashboard. A manual force flag overrides both.
 */

const manager = require("./routerConnectionManager");
const READ_TIMEOUT_MS = 4000;

function withTimeout(promise, ms = READ_TIMEOUT_MS, fallback = []) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function read(deviceOrId, path, proplist = null, force = false) {
  if (typeof deviceOrId === "object" && deviceOrId?.is_online === false && !force) {
    return [];
  }
  if (typeof deviceOrId === "string" && global.dbAvailable && global.db && !force) {
    try {
      const result = await global.db.query(
        "SELECT is_online FROM mikrotik_connections WHERE id = $1",
        [deviceOrId],
      );
      if (result.rows[0] && result.rows[0].is_online === false) {
        return [];
      }
    } catch {
      // fall through to the live query
    }
  }
  try {
    const result = await withTimeout(
      manager.print(deviceOrId, path, proplist),
      READ_TIMEOUT_MS,
      [],
    );
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

module.exports = { read, withTimeout, READ_TIMEOUT_MS };
