#!/usr/bin/env bash
# One-command VPS bootstrap for Giraffe Networks Billing.
# Prompts for the handful of values only you can supply, generates strong
# secrets, writes .env, starts the full stack (app + Postgres + FreeRADIUS +
# Caddy with automatic HTTPS) and verifies it is healthy.
set -euo pipefail

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ask() {
  # ask VAR "label" "default"
  local var="$1" label="$2" default="${3:-}" value
  if [ -n "${!var:-}" ]; then return; fi
  if [ -n "$default" ]; then
    read -r -p "$label [$default]: " value
    value="${value:-$default}"
  else
    read -r -p "$label: " value
  fi
  printf -v "$var" '%s' "$value"
}
secret() { openssl rand -hex "${1:-32}"; }

say "Preflight"
for cmd in docker openssl curl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "$cmd is required." >&2; exit 1; }
done
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is required." >&2; exit 1; }
[ -f docker-compose.vps.yml ] || { echo "Run this from the repository root." >&2; exit 1; }

say "Configuration"
ask DOMAIN "Public domain (e.g. billing.example.com)"
ask ACME_EMAIL "Email for Let's Encrypt notices" "admin@${DOMAIN}"
ask INITIAL_ADMIN_EMAIL "Admin login email" "admin@${DOMAIN}"
ask INITIAL_ADMIN_PASSWORD "Admin password"
ask COMPANY_NAME "Company name" "Giraffe Networks"
ask MPESA_CONSUMER_KEY "M-Pesa consumer key (Enter to skip)" ""
ask MPESA_CONSUMER_SECRET "M-Pesa consumer secret (Enter to skip)" ""
ask MPESA_SHORTCODE "M-Pesa paybill/shortcode (Enter to skip)" ""
ask MPESA_PASSKEY "M-Pesa passkey (Enter to skip)" ""
ask TELEGRAM_BOT_TOKEN "Telegram bot token (Enter to skip)" ""
ask TELEGRAM_ADMIN_CHAT_ID "Telegram admin chat ID (Enter to skip)" ""
ask ROUTER_IP "MikroTik IP for later router setup (Enter to skip)" ""
ask RADIUS_BIND_IP "Address to bind RADIUS UDP ports" "0.0.0.0"

[ -n "$DOMAIN" ] || { echo "Domain is required." >&2; exit 1; }
[ -n "$INITIAL_ADMIN_PASSWORD" ] || { echo "Admin password is required." >&2; exit 1; }

say "Generating secrets"
DB_PASSWORD="$(secret 32)"
JWT_SECRET="$(secret 32)"
ENCRYPTION_KEY="$(secret 32)"
RADIUS_SECRET="$(secret 24)"
MPESA_C2B_SECRET="$(secret 24)"

APP_URL="https://${DOMAIN}"
MPESA_CALLBACK_URL="${APP_URL}/api/payments/mpesa/callback"

say "Writing .env"
cat > .env <<EOF
DOMAIN=${DOMAIN}
ACME_EMAIL=${ACME_EMAIL}
APP_URL=${APP_URL}
PUBLIC_APP_URL=${APP_URL}
VITE_PUBLIC_APP_URL=${APP_URL}
CORS_ORIGIN=${APP_URL}
COMPANY_NAME=${COMPANY_NAME}
RADIUS_BIND_IP=${RADIUS_BIND_IP}

DB_NAME=mikrotik_config_builder
DB_USER=postgres
DB_PASSWORD=${DB_PASSWORD}
JWT_SECRET=${JWT_SECRET}
ENCRYPTION_KEY=${ENCRYPTION_KEY}
RADIUS_SECRET=${RADIUS_SECRET}

INITIAL_ADMIN_EMAIL=${INITIAL_ADMIN_EMAIL}
INITIAL_ADMIN_PASSWORD=${INITIAL_ADMIN_PASSWORD}

MPESA_CONSUMER_KEY=${MPESA_CONSUMER_KEY}
MPESA_CONSUMER_SECRET=${MPESA_CONSUMER_SECRET}
MPESA_SHORTCODE=${MPESA_SHORTCODE}
MPESA_PASSKEY=${MPESA_PASSKEY}
MPESA_CALLBACK_URL=${MPESA_CALLBACK_URL}
MPESA_C2B_SECRET=${MPESA_C2B_SECRET}
PAYMENT_WALL_URL=${APP_URL}/hotspot

TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN}
TELEGRAM_ADMIN_CHAT_ID=${TELEGRAM_ADMIN_CHAT_ID}

# Saved for scripts/router-setup.sh
ROUTER_IP=${ROUTER_IP}
EOF
chmod 600 .env
echo "Saved .env (mode 600). Back it up securely — ENCRYPTION_KEY must never change."

say "Checking DNS"
RESOLVED="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | head -n1 | awk '{print $1}' || true)"
if [ -n "$RESOLVED" ]; then
  echo "$DOMAIN resolves to $RESOLVED"
else
  echo "WARNING: $DOMAIN does not resolve yet. Point its A record at this VPS before Caddy requests a certificate."
fi

say "Starting the stack"
docker compose -f docker-compose.vps.yml pull
docker compose -f docker-compose.vps.yml up -d --build

say "Waiting for health"
for i in $(seq 1 60); do
  if curl -fsS --max-time 5 "${APP_URL}/api/health" >/dev/null 2>&1; then
    echo "Healthy at ${APP_URL}"
    break
  fi
  if [ "$i" -eq 60 ]; then
    echo "Health check timed out. Showing container status and logs:" >&2
    docker compose -f docker-compose.vps.yml ps >&2
    docker compose -f docker-compose.vps.yml logs --tail=100 >&2
    exit 1
  fi
  printf '.'
  sleep 5
done

say "Done"
echo "Open ${APP_URL} and sign in with ${INITIAL_ADMIN_EMAIL}."
echo "Next: register the M-Pesa C2B URLs printed by the app, then run scripts/router-setup.sh ${ROUTER_IP}"
echo "Verify anytime with: bash scripts/verify.sh ${DOMAIN}"
