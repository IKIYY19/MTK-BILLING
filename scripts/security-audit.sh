#!/usr/bin/env bash
# Read-only security audit of the deployed configuration.
# Never changes anything — prints findings and recommended actions.
set -uo pipefail

WARN=0
check_weak() {
  local name="$1" value="$2"
  if [ -z "$value" ]; then
    printf '  \033[0;31mFAIL\033[0m %s is empty\n' "$name"; WARN=1; return
  fi
  case "$value" in
    *your-isp*|*example.com*|admin123|password|changeme|change-me|wamasaku2100**|Giraffe@2026)
      printf '  \033[0;31mWEAK\033[0m %s still looks like a default\n' "$name"; WARN=1 ;;
    *)
      if [ "${#value}" -lt 16 ]; then
        printf '  \033[0;33mSHORT\033[0m %s is under 16 characters\n' "$name"; WARN=1
      else
        printf '  \033[0;32mOK\033[0m   %s\n' "$name"
      fi ;;
  esac
}

echo "Security audit"
echo

if [ -f .env ]; then
  # shellcheck disable=SC1091
  set -a; . ./.env; set +a
else
  echo "No .env in this directory — reading from the running compose service is not possible here."
fi

echo "Credentials:"
check_weak "DB_PASSWORD" "${DB_PASSWORD:-}"
check_weak "JWT_SECRET" "${JWT_SECRET:-}"
check_weak "ENCRYPTION_KEY" "${ENCRYPTION_KEY:-}"
check_weak "RADIUS_SECRET" "${RADIUS_SECRET:-}"
check_weak "INITIAL_ADMIN_PASSWORD" "${INITIAL_ADMIN_PASSWORD:-}"
check_weak "INITIAL_ADMIN_EMAIL" "${INITIAL_ADMIN_EMAIL:-}"

echo
echo "Exposure:"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.vps.yml}"
if [ -f "$COMPOSE_FILE" ]; then
  grep -nE '0\.0\.0\.0:1812|0\.0\.0\.0:1813|0\.0\.0\.0:3799' "$COMPOSE_FILE" >/dev/null 2>&1 \
    && echo "  \033[0;33mNOTE\033[0m RADIUS UDP ports are exposed to all interfaces — restrict with a firewall to your router IP where possible" \
    || echo "  \033[0;32mOK\033[0m   RADIUS ports are not wildcard-bound"
else
  echo "  SKIP compose file not found ($COMPOSE_FILE)"
fi

echo
if [ "$WARN" -eq 0 ]; then
  echo "No obvious weak defaults found."
else
  echo "Review the items above. Rotate secrets in .env, then recreate the affected containers."
  echo "Do NOT change ENCRYPTION_KEY — saved router passwords would become unreadable."
fi
