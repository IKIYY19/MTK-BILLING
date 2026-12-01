#!/bin/bash
set -euo pipefail

COMPOSE="docker compose"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.production.yml}"

if [ ! -f .env ]; then
  echo ".env is missing. Create it from .env.example and set production values." >&2
  exit 1
fi

for key in DOMAIN DB_PASSWORD JWT_SECRET ENCRYPTION_KEY RADIUS_SECRET INITIAL_ADMIN_PASSWORD GENIEACS_UI_JWT_SECRET; do
  value="$(grep -E "^${key}=" .env | head -n 1 | cut -d= -f2- || true)"
  if [ -z "$value" ] || printf '%s' "$value" | grep -Eqi 'replace|change-me|your-|example|admin123'; then
    echo "Refusing to deploy: ${key} is missing or still a placeholder." >&2
    exit 1
  fi
done

if [ "${PULL_IMAGES:-false}" = "true" ]; then
  $COMPOSE -f "$COMPOSE_FILE" pull
fi

$COMPOSE -f "$COMPOSE_FILE" up -d --build
$COMPOSE -f "$COMPOSE_FILE" ps
