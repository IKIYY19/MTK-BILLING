#!/usr/bin/env bash
# External watchdog. Run from the VPS crontab (not inside the app) so alerts
# still work when the app itself is down.
#   */5 * * * * cd /opt/MTK-BILLING && bash scripts/watchdog.sh >> /var/log/watchdog.log 2>&1
set -uo pipefail

if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a; . ./.env; set +a
fi
DOMAIN="${DOMAIN:-${APP_URL#https://}}"
BASE="https://${DOMAIN}"
STATE="/tmp/billing-watchdog-state"
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TELEGRAM_ADMIN_CHAT_ID="${TELEGRAM_ADMIN_CHAT_ID:-}"

notify() {
  [ -n "$TELEGRAM_BOT_TOKEN" ] && [ -n "$TELEGRAM_ADMIN_CHAT_ID" ] || return 0
  curl -fsS --max-time 10 -X POST \
    "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
    -H 'Content-Type: application/json' \
    -d "{\"chat_id\":\"${TELEGRAM_ADMIN_CHAT_ID}\",\"text\":\"$1\"}" >/dev/null 2>&1 || true
}

STATUS="up"
if ! curl -fsS --max-time 15 "${BASE}/api/health" >/dev/null 2>&1; then
  STATUS="down"
fi
[ -n "${ROUTER_IP:-}" ] || STATUS="$STATUS"

PREVIOUS="$(cat "$STATE" 2>/dev/null || echo unknown)"
if [ "$STATUS" != "$PREVIOUS" ]; then
  echo "$STATUS" > "$STATE"
  if [ "$STATUS" = "down" ]; then
    notify "🚨 Billing app is DOWN — ${BASE}/api/health did not respond."
  else
    notify "✅ Billing app is back UP — ${BASE}"
  fi
fi

# Router reachability (informational, transition-only)
if [ -n "${ROUTER_IP:-}" ]; then
  RSTATE="/tmp/billing-watchdog-router"
  RSTATUS="up"
  ping -c 1 -W 2 "$ROUTER_IP" >/dev/null 2>&1 || RSTATUS="down"
  RPREV="$(cat "$RSTATE" 2>/dev/null || echo unknown)"
  if [ "$RSTATUS" != "$RPREV" ]; then
    echo "$RSTATUS" > "$RSTATE"
    if [ "$RSTATUS" = "down" ]; then
      notify "🚨 Router ${ROUTER_IP} is not responding to ping."
    else
      notify "✅ Router ${ROUTER_IP} is reachable again."
    fi
  fi
fi
