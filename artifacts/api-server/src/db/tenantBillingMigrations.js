/**
 * Tenant platform billing (SaaS subscription) migrations.
 *
 * Tenants are the paying customers of the platform. Each tenant gets a trial,
 * then pays a monthly platform fee via M-Pesa STK Push. These tables are
 * separate from the ISP's own customer invoices/subscriptions.
 */

const migrations = [
  `CREATE TABLE IF NOT EXISTS tenant_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
    plan VARCHAR(20) NOT NULL DEFAULT 'trial',
    status VARCHAR(20) NOT NULL DEFAULT 'trial',
    trial_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    trial_ends_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 days'),
    grace_ends_at TIMESTAMPTZ,
    paid_until TIMESTAMPTZ,
    last_payment_id UUID,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tenant_subscriptions_status ON tenant_subscriptions(status)`,
  `CREATE TABLE IF NOT EXISTS tenant_platform_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    plan VARCHAR(20) NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    phone VARCHAR(50) NOT NULL,
    reference VARCHAR(100) NOT NULL UNIQUE,
    checkout_request_id VARCHAR(255),
    merchant_request_id VARCHAR(255),
    mpesa_receipt VARCHAR(100),
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    provider_response JSONB,
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tenant_platform_payments_checkout ON tenant_platform_payments(checkout_request_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tenant_platform_payments_tenant ON tenant_platform_payments(tenant_id, created_at DESC)`,
];

async function runTenantBillingMigrations(db) {
  for (const migration of migrations) {
    try {
      await db.query(migration);
    } catch (error) {
      console.error("Tenant billing migration failed:", error.message);
    }
  }
  console.log("Tenant billing migrations completed");
}

module.exports = { migrations, runTenantBillingMigrations };
