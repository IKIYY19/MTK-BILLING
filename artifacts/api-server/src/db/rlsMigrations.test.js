const test = require("node:test");
const assert = require("node:assert/strict");
const { rlsMigrations } = require("./rlsMigrations");

const sql = rlsMigrations.join("\n");

test("billing tables without tenant_id use parent-scoped RLS policies", () => {
  for (const table of [
    "credit_notes",
    "usage_records",
    "wallets",
    "wallet_transactions",
    "reviews",
    "staff_points",
  ]) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`CREATE POLICY tenant_isolation ON ${table}`));
  }
});

test("grace period config is tenant-scoped", () => {
  assert.match(sql, /ALTER TABLE grace_period_config ADD COLUMN IF NOT EXISTS tenant_id/);
  assert.match(sql, /CREATE POLICY tenant_isolation ON grace_period_config/);
});

test("all tenant policies fail closed when the setting is missing", () => {
  assert.match(sql, /WHEN current_setting\('app\.current_tenant_id', true\) IS NULL THEN false/);
});
