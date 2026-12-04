# Deploy the billing system anywhere

One Compose file runs the whole system on **Dokploy, plain Docker, or any Compose-compatible host**:

- `app` — API + built React dashboard (port `APP_PORT`, default `5080`)
- `postgres` — billing + RADIUS database (internal)
- `radius` — FreeRADIUS (UDP 1812/1813/3799)
- `wg` (inside `app`) — WireGuard for routers behind CGNAT (UDP `WG_PORT`, default 51820)

No hardcoded IP addresses. All public URLs come from environment variables.

---

## 1. Generate secrets

```bash
openssl rand -hex 32   # DB_PASSWORD
openssl rand -hex 32   # JWT_SECRET
openssl rand -hex 32   # ENCRYPTION_KEY
openssl rand -hex 24   # RADIUS_SECRET
```

Keep `ENCRYPTION_KEY` stable forever — changing it makes saved router passwords unreadable.

---

## 2. Plain Docker VPS / any Linux host

```bash
git clone https://github.com/IKIYY19/MTK-BILLING.git
cd MTK-BILLING
cp .env.example .env
```

Edit `.env`:

```env
DB_PASSWORD=<generated>
JWT_SECRET=<generated>
ENCRYPTION_KEY=<generated>
RADIUS_SECRET=<generated>
INITIAL_ADMIN_EMAIL=admin@example.com
INITIAL_ADMIN_PASSWORD=<strong password>
APP_URL=https://billing.example.com
PUBLIC_APP_URL=https://billing.example.com
VITE_PUBLIC_APP_URL=https://billing.example.com
CORS_ORIGIN=https://billing.example.com
CAPPORT_PORTAL_URL=https://billing.example.com/hotspot
MPESA_CALLBACK_URL=https://billing.example.com/api/mpesa/callback
```

Then:

```bash
docker compose -f docker-compose.dokploy.yml up -d --build
docker compose -f docker-compose.dokploy.yml logs -f app
```

Health check: `curl -I https://billing.example.com/api/health` → `200`.

Open `https://billing.example.com` and sign in with `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_PASSWORD`.

### Reverse proxy (Caddy example)

```caddyfile
billing.example.com {
  encode gzip
  reverse_proxy 127.0.0.1:5080
}
```

You can also use Traefik, Nginx, Cloudflare Tunnel, or Dokploy's built-in Traefik.

---

## 3. Dokploy

1. Create a **Compose** service in your project.
2. Repository: `https://github.com/IKIYY19/MTK-BILLING`, branch `main`.
3. Compose path: `./docker-compose.dokploy.yml`.
4. In **Environment**, paste only the variables you need to change (see `.env.example`). Do not paste duplicate keys.
5. In **Domains**, add your domain and point it at container port `5000`. Enable HTTPS for a Let's Encrypt certificate.
6. Set `APP_URL` to the **same public URL** you added in Domains.
7. Deploy. Check **Containers** — all three should be `running`.

Dokploy handles 80/443 and TLS; the app still listens internally on 5000. `APP_PORT` only controls the direct host port (5080 by default) and can be removed if you only use the domain.

---

## 4. Configure the router (MikroTik)

On the router:

```routeros
/radius add address=<server-ip-or-domain> service=ppp,hotspot \
    secret=<RADIUS_SECRET> authentication-port=1812 accounting-port=1813
/ppp aaa set use-radius=yes accounting=yes
/ip hotspot profile set <profile> use-radius=yes
```

In the billing UI:

1. **Routers** → add the router with its API IP, username, password and port 8728.
2. Fix RouterOS API access if the server IP is not allowed:

```routeros
/ip service set [find name=api] available-from="<existing>,,<server-ip>/32"
```

3. **Integrations** → set SMS/WhatsApp/Telegram/AI credentials.
4. **Captive portal** → the hotspot handoff page should point to `APP_URL/hotspot`.
5. DHCP option 114 (captive portal API) should point to `APP_URL/capport`.

Routers behind CGNAT can join the built-in WireGuard tunnel from **Router Link**; set `WG_SERVER_ENDPOINT` to your public server IP/domain.

---

## 5. AI assistant

The admin AI assistant is configured entirely in **Integrations → AI Assistant**:

- Any OpenAI-compatible endpoint: OpenAI, OpenRouter, Groq, Gemini, Ollama, custom.
- `AI_PROVIDER`, `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY`, `AI_TIMEOUT_MS`.
- **Fetch models** detects available models; choose one from the dropdown.
- **Allow AI to make changes** enables create/update/delete tools; every change is audited.
- **Telegram control** + chat ID allowlist lets you command billing from a bot (polling, no webhook needed).

---

## 6. M-Pesa and public callbacks

Daraja cannot call `localhost` or private IPs. Set:

```env
MPESA_CALLBACK_URL=https://billing.example.com/api/mpesa/callback
```

Register that URL in Safaricom Daraja and use the C2B secret shown in the app.

---

## 7. Upgrades, health and backups

```bash
cd MTK-BILLING
git pull
docker compose -f docker-compose.dokploy.yml up -d --build
docker compose -f docker-compose.dokploy.yml ps
docker compose -f docker-compose.dokploy.yml logs --tail=100 app
```

Migrations run automatically on startup.

Database backup:

```bash
docker compose -f docker-compose.dokploy.yml exec -T postgres \
  pg_dump -U postgres mikrotik_config_builder | gzip > db-$(date +%F).sql.gz
```

Also back up the `pgdata` and `wg-config` volumes.

---

## 8. Ports to open

| Port | Purpose |
|---|---|
| 80 / 443 | HTTP→HTTPS and dashboard (via reverse proxy) |
| `APP_PORT` (5080) | Direct app access (optional if using a proxy) |
| UDP 1812 / 1813 | RADIUS auth + accounting |
| UDP 3799 | CoA / PoD |
| UDP `WG_PORT` (51820) | WireGuard router tunnel |

Do not expose PostgreSQL publicly.
