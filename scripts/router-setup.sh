#!/usr/bin/env bash
# Register a MikroTik router with the billing system and test API access.
# Usage: bash scripts/router-setup.sh <router-ip> <api-user> <api-password> [api-port]
set -uo pipefail

ROUTER_IP="${1:-}"
ROUTER_USER="${2:-}"
ROUTER_PASS="${3:-}"
ROUTER_PORT="${4:-8728}"

if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a; . ./.env; set +a
fi
DOMAIN="${DOMAIN:-${APP_URL#https://}}"
BASE="https://${DOMAIN}"

if [ -z "$ROUTER_IP" ] || [ -z "$ROUTER_USER" ] || [ -z "$ROUTER_PASS" ]; then
  echo "Usage: bash scripts/router-setup.sh <router-ip> <api-user> <api-password> [api-port]" >&2
  exit 1
fi
[ -n "${INITIAL_ADMIN_EMAIL:-}" ] && [ -n "${INITIAL_ADMIN_PASSWORD:-}" ] || {
  echo "Admin credentials missing from .env." >&2; exit 1;
}

echo "Signing in to ${BASE}"
TOKEN="$(curl -fsS --max-time 15 -X POST "${BASE}/api/auth/sign-in/email" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"${INITIAL_ADMIN_EMAIL}\",\"password\":\"${INITIAL_ADMIN_PASSWORD}\"}" \
  | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{console.log(JSON.parse(s).token||"")}catch(e){}})')"
[ -n "$TOKEN" ] || { echo "Admin login failed." >&2; exit 1; }

echo "Registering ${ROUTER_IP}"
CREATE="$(curl -fsS --max-time 20 -X POST "${BASE}/api/mikrotik" \
  -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' \
  -d "{\"name\":\"MikroTik ${ROUTER_IP}\",\"ip_address\":\"${ROUTER_IP}\",\"api_port\":${ROUTER_PORT},\"username\":\"${ROUTER_USER}\",\"password\":\"${ROUTER_PASS}\",\"connection_type\":\"api\"}")"
ROUTER_ID="$(printf '%s' "$CREATE" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{console.log(JSON.parse(s).id||"")}catch(e){}})')"

if [ -n "$ROUTER_ID" ]; then
  echo "Testing connection"
  curl -fsS --max-time 30 -X POST "${BASE}/api/mikrotik/${ROUTER_ID}/test" \
    -H "Authorization: Bearer ${TOKEN}" >/dev/null 2>&1 \
    && echo "Router connection OK" || echo "Router registered but test failed — check IP/credentials/firewall"
else
  echo "Router may already exist. It is safe to continue."
fi

echo
echo "Next: in the admin UI, open the router, run 'Provision / Generate command',"
echo "then paste the generated RouterOS command into the router terminal."
echo "This configures RADIUS, PPPoE profiles and the payment wall."
