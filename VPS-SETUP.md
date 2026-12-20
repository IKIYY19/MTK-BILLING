# VPS setup (one command)

This deploys the complete billing system on a fresh Linux VPS:

- **app** — API + customer/admin portals
- **postgres** — billing and RADIUS database
- **radius** — FreeRADIUS (UDP 1812/1813/3799)
- **caddy** — automatic HTTPS for your domain (Let's Encrypt)

## 1. Requirements

- Ubuntu 22.04+ VPS with Docker Engine and Compose v2 installed
- A domain with an **A record pointing at the VPS** (required before Let's Encrypt)
- Ports open in the VPS firewall: `80/tcp`, `443/tcp`, `1812/udp`, `1813/udp`, `3799/udp`
- Your M-Pesa credentials (can be skipped and added later)
- A Telegram bot token/chat ID if you want reset-code notifications (optional)

## 2. Run the bootstrap

```bash
git clone https://github.com/IKIYY19/MTK-BILLING.git
cd MTK-BILLING
bash vps-bootstrap.sh
```

The script asks for the values only you know, generates strong secrets, writes
`.env` (mode 600), starts the stack, and waits for `https://<domain>/api/health`.

**Back up `.env` immediately.** The `ENCRYPTION_KEY` must never change — changing it
makes saved router passwords unreadable.

## 3. Verify

```bash
bash scripts/verify.sh <your-domain>
```

This checks containers, health, admin login, the updates manifest, M-Pesa URL
configuration, FreeRADIUS listeners and the backup cron.

## 4. M-Pesa (after the domain is live)

Sign in to the admin portal and open **Settings → Updates** to see what shipped.
Register the C2B URLs printed by:

```
GET /api/payments/mpesa/c2b/urls
```

The STK callback URL is derived from your domain automatically.

## 5. Router

Add a MikroTik connection in the admin UI, then run:

```bash
bash scripts/router-setup.sh <router-ip> <router-api-user> <router-api-password>
```

It generates a one-line RouterOS provisioning command from the app; paste it into
the router terminal to configure RADIUS, PPPoE, profiles and the payment wall.

## 6. Common follow-ups

| Need | Where |
|---|---|
| See what changed | Settings → Updates |
| Trigger customer backup | Admin → Customers → Backup |
| Reset a customer PIN | Admin → customer detail → New Login / Reset Code |
| View the public URLs | Settings (or `/api/payments/mpesa/c2b/urls`) |

## Files

| File | Purpose |
|---|---|
| `vps-bootstrap.sh` | Guided installer |
| `docker-compose.vps.yml` | App + DB + FreeRADIUS + Caddy |
| `Caddyfile` | Automatic HTTPS reverse proxy |
| `scripts/verify.sh` | Post-install checks |
| `scripts/router-setup.sh` | MikroTik provisioning helper |
| `updates.json` | Real changelog shown under Settings → Updates |
