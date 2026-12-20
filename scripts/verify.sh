#!/usr/bin/env bash
# Post-install verification for the VPS deployment.
# Usage: bash scripts/verify.sh [domain]
set -uo pipefail

DOMAIN="${1:-}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.vps.yml}"
if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a; . ./.env; set +a
fi
DOMAIN="${DOMAIN:-${DOMAIN_ENV:-${APP_URL#https://}}}"
BASE="https://${DOMAIN}"

ok()   { printf '  \033[0;32mOK\033[0m   %s\n' "$1"; }
fail() { printf '  \033[0;31mFAIL\033[0m %s\n' "$1"; FAILED=1; }
FAILED=0

echo "Verifying ${BASE}"
echo

echo "Containers:"
docker compose -f "$COMPOSE_FILE" ps 2>/dev/null || fail "docker compose ps"

echo
echo "Endpoints:"
if curl -fsS --max-time 10 "${BASE}/api/health" >/dev/null 2>&1; then ok "health"; else fail "health"; fi

TOKEN=""
if [ -n "${INITIAL_ADMIN_EMAIL:-}" ] && [ -n "${INITIAL_ADMIN_PASSWORD:-}" ]; then
  TOKEN="$(curl -fsS --max-time 10 -X POST "${BASE}/api/auth/sign-in/email" \
    -H 'Content-Type: application/json' \
    -d "{\"email\":\"${INITIAL_ADMIN_EMAIL}\",\"password\":\"${INITIAL_ADMIN_PASSWORD}\"}" \
    2>/dev/null | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{console.log(JSON.parse(s).token||"")}catch(e){}})')"
  [ -n "$TOKEN" ] && ok "admin login" || fail "admin login"
else
  echo "  SKIP admin login (credentials not in .env)"
fi

if [ -n "$TOKEN" ]; then
  curl -fsS --max-time 10 -H "Authorization: Bearer $TOKEN" "${BASE}/api/settings/updates" \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const o=JSON.parse(s);console.log(o.entries&&o.entries.length>0?"  OK   updates ("+o.entries.length+" entries)":"  FAIL updates empty")})' \
    || fail "updates"
  curl -fsS --max-time 10 -H "Authorization: Bearer $TOKEN" "${BASE}/api/payments/mpesa/c2b/urls" >/dev/null 2>&1 \
    && ok "M-Pesa URL config" || fail "M-Pesa URL config"
fi

echo
echo "RADIUS listeners:"
if docker compose -f "$COMPOSE_FILE" exec -T radius sh -c 'grep -q ":0714" /proc/net/udp && grep -q ":0715" /proc/net/udp' 2>/dev/null; then
  ok "1812/1813 listening in FreeRADIUS"
else
  fail "1812/1813 listeners"
fi

echo
echo "Backups:"
docker compose -f "$COMPOSE_FILE" exec -T app sh -c 'ls /app/artifacts/api-server/src/cron/customerDataBackup.js >/dev/null 2>&1' \
  && ok "customer backup cron present" || fail "customer backup cron"

echo
if [ "$FAILED" -eq 0 ]; then
  echo "All checks passed."
else
  echo "Some checks failed — review output above."
  exit 1
fi
