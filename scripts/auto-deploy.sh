#!/usr/bin/env bash
# Private auto-deploy watcher.
# Polls GitHub for new commits on main and triggers Dokploy compose.deploy
# through the local API. No public webhook or exposed Dokploy UI required.
#
# Install: copy to /usr/local/bin/mtk-autodeploy.sh, put credentials in
# /root/.mtk-autodeploy.env (mode 600), and schedule every 5 minutes via cron.
set -uo pipefail

ENV_FILE="${MTK_AUTO_DEPLOY_ENV:-/root/.mtk-autodeploy.env}"
STATE_FILE="${MTK_AUTO_DEPLOY_STATE:-/var/lib/mtk-autodeploy/last_sha}"
COMPOSE_ID="${MTK_COMPOSE_ID:-K4BIPi3ywKpxW1y2cNgGP}"
DOKPLOY_URL="${MTK_DOKPLOY_URL:-http://127.0.0.1:3000}"
REPO="${MTK_REPO:-IKIYY19/MTK-BILLING}"
BRANCH="${MTK_BRANCH:-main}"

[ -f "$ENV_FILE" ] || { echo "$(date -u) missing $ENV_FILE"; exit 1; }
# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a
[ -n "${DOKPLOY_EMAIL:-}" ] && [ -n "${DOKPLOY_PASSWORD:-}" ] || {
  echo "$(date -u) missing Dokploy credentials"; exit 1;
}

mkdir -p "$(dirname "$STATE_FILE")"

SHA="$(curl -fsS --max-time 20 \
  -H 'Accept: application/vnd.github+json' \
  "https://api.github.com/repos/${REPO}/commits/${BRANCH}" \
  | jq -r '.sha // empty')"
[ -n "$SHA" ] || { echo "$(date -u) could not read GitHub HEAD"; exit 1; }

LAST="$(cat "$STATE_FILE" 2>/dev/null || true)"
if [ "$SHA" = "$LAST" ]; then exit 0; fi
echo "$(date -u) new commit $SHA (previous: ${LAST:-none})"

# Sign in to local Dokploy API
COOKIE_JAR="$(mktemp)"
trap 'rm -f "$COOKIE_JAR"' EXIT
curl -fsS --max-time 20 -c "$COOKIE_JAR" -X POST \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"${DOKPLOY_EMAIL}\",\"password\":\"${DOKPLOY_PASSWORD}\"}" \
  "${DOKPLOY_URL}/api/auth/sign-in/email" >/dev/null || {
    echo "$(date -u) Dokploy sign-in failed"; exit 1;
  }

INPUT="$(printf '{"0":{"json":{"id":"%s","type":"compose"}}}' "$COMPOSE_ID" | jq -sRr @uri)"
get_status() {
  curl -fsS --max-time 20 -b "$COOKIE_JAR" \
    "${DOKPLOY_URL}/api/trpc/deployment.allByType?batch=1&input=${INPUT}" \
    | jq -r '.[0].result.data.json[0].status // empty'
}

# Skip if a deployment is already running
STATUS="$(get_status)"
if [ "$STATUS" = "running" ]; then
  echo "$(date -u) deployment already running — will retry next poll"
  exit 0
fi

# Trigger deploy
curl -fsS --max-time 30 -b "$COOKIE_JAR" -X POST \
  -H 'Content-Type: application/json' \
  -d "{\"0\":{\"json\":{\"composeId\":\"${COMPOSE_ID}\"}}}" \
  "${DOKPLOY_URL}/api/trpc/compose.deploy?batch=1" >/dev/null || {
    echo "$(date -u) compose.deploy failed"; exit 1;
  }
echo "$(date -u) deploy triggered for $SHA"

# Wait up to 12 minutes for completion, then record SHA
for i in $(seq 1 48); do
  sleep 15
  STATUS="$(get_status)"
  if [ "$STATUS" = "done" ]; then
    printf '%s\n' "$SHA" > "$STATE_FILE"
    echo "$(date -u) deploy done for $SHA"
    exit 0
  fi
  if [ "$STATUS" = "cancelled" ] || [ "$STATUS" = "error" ]; then
    echo "$(date -u) deploy ended with $STATUS — will retry next poll"
    exit 1
  fi
done
echo "$(date -u) deploy did not finish within 12m — will retry next poll"
