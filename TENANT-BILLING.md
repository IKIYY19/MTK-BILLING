# Tenant platform billing

This billing system is sold to **ISP owners (tenants)**, not to hotspot
customers. Tenants bill their own subscribers inside the app; they pay us a
monthly platform fee through this module.

## Subscription rules

| Stage | Price | Notes |
|---|---|---|
| Trial | Free, 5 days | Full access from signup (email or Google) |
| Grace | Free, 2 days | After trial; full access with a warning banner |
| Read-only | — | After grace until payment; no writes |
| Basic | Ksh 500 / 30 days | Up to 100 clients **and** up to Ksh 7,500 collected in the calendar month |
| Pro | Ksh 1,000 / 30 days | Unlimited clients and unlimited collected revenue |

Exceeding the Basic client or revenue limit does **not** stop existing service.
It shows an upgrade prompt and blocks adding new clients until Pro is paid.

Revenue is calculated as the sum of `payments.amount` for the current calendar
month, joined through each payment's customer to the tenant. Client count is
`COUNT(customers)` for the tenant.

## Payment flow

1. Tenant opens **Plan & Billing** and enters the M-Pesa phone number.
2. `POST /api/tenant-billing/checkout` sends an STK Push using the configured
   live M-Pesa integration and records a pending `tenant_platform_payments` row.
3. Safaricom posts to `POST /api/payments/mpesa/callback`. The callback router
   recognizes the checkout request ID, verifies the transaction against Daraja,
   marks the payment paid and extends `paid_until` by 30 days.
4. If the callback is delayed, **Check payment** (`POST /api/tenant-billing/verify`)
   queries Daraja directly and applies the same result.

The public tenant signup endpoint is `POST /api/public/tenant-register`; Google
signup (`POST /api/auth/google` with `signup: true`) creates a tenant, its first
admin and the trial as well.

### Email verification

Email/password signup does **not** issue a session immediately. It creates the
tenant as unverified and sends a 6-digit code (valid 10 minutes, 5 attempts)
to `POST /api/public/verify-email`; only that endpoint returns a token. Login
rejects unverified accounts and sends the user back to `/signup?verify=...`.
`POST /api/public/resend-otp` issues a new code. Google signup skips OTP because
Google has already verified the email address.

This requires SMTP to be configured (`EMAIL_FROM`, `SMTP_HOST`, `SMTP_PORT`,
`SMTP_USER`, `SMTP_PASSWORD`, `SMTP_SECURE`). Existing accounts default to
verified so nobody is locked out.

## Configuration (environment variables)

| Variable | Default |
|---|---|
| `TENANT_TRIAL_DAYS` | `5` |
| `TENANT_GRACE_DAYS` | `2` |
| `TENANT_BASIC_PRICE` | `500` |
| `TENANT_PRO_PRICE` | `1000` |
| `TENANT_CLIENT_LIMIT` | `100` |
| `TENANT_REVENUE_LIMIT` | `7500` |

These are already declared in `docker-compose.dokploy.yml` and `.env.example`.
Change them in Dokploy → MTK Billing Stack → Environment, then redeploy.

## Database

On startup, migrations create:

- `tenant_subscriptions` — one row per tenant: plan, status, trial/grace/paid dates.
- `tenant_platform_payments` — STK payment attempts and receipts.

Both tables are covered by the existing row-level-security tenant policies.

## Enforcement

`tenantBillingGuard` runs on every `/api` request. It:

- ignores public routes, login/2FA, the billing endpoints themselves and super admins;
- blocks all writes (except GET) for suspended tenants with `TENANT_READ_ONLY`;
- blocks client creation for over-limit Basic tenants with `TENANT_UPGRADE_REQUIRED`.

Customer self-registration (`POST /api/public/register`) applies the same two
checks for non-default tenants.
