/** Calendar events (tenant-scoped) for the billing calendar. */

const migrations = [
  `CREATE TABLE IF NOT EXISTS calendar_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    event_type VARCHAR(40) NOT NULL DEFAULT 'custom',
    start_at TIMESTAMPTZ NOT NULL,
    end_at TIMESTAMPTZ,
    all_day BOOLEAN NOT NULL DEFAULT false,
    color VARCHAR(20) DEFAULT '#3b82f6',
    reminder_minutes INTEGER DEFAULT 0,
    created_by UUID,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_calendar_events_tenant_start
   ON calendar_events(tenant_id, start_at)`,
];

async function runCalendarMigrations(db) {
  for (const migration of migrations) {
    try {
      await db.query(migration);
    } catch (error) {
      console.error("Calendar migration failed:", error.message);
    }
  }
  console.log("Calendar migrations completed");
}

module.exports = { migrations, runCalendarMigrations };
