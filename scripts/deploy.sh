#!/usr/bin/env bash
# Deploy on the VPS: pull main → install → build → migrate → restart PM2.
# Invoked by GitHub Actions over SSH (or manually: bash scripts/deploy.sh).
set -euo pipefail

APP_DIR="${APP_DIR:-/www/wwwroot/clonedrive-backend}"
PM2_NAME="${PM2_NAME:-clonedrive-api}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/health}"

cd "$APP_DIR"

echo "==> $(date -u +%Y-%m-%dT%H:%M:%SZ) deploy in $APP_DIR"

# Keep server .env; never overwrite from git.
if [[ ! -f .env ]]; then
  echo "ERROR: $APP_DIR/.env missing. Create it once on the server before deploying."
  exit 1
fi

echo "==> git fetch + reset to origin/main"
git fetch origin main
git reset --hard origin/main
git clean -fd -e .env -e node_modules -e dist

echo "==> npm ci"
# Full install: nest build needs @nestjs/cli (devDependency).
npm ci

echo "==> build"
npm run build
test -f dist/main.js

echo "==> migrate"
set -a
# shellcheck disable=SC1091
source .env
set +a
npx drizzle-kit migrate

echo "==> pm2 restart $PM2_NAME"
if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
  pm2 restart "$PM2_NAME" --update-env
else
  pm2 start dist/main.js --name "$PM2_NAME" \
    --cwd "$APP_DIR" \
    --node-args="--env-file=${APP_DIR}/.env"
fi
pm2 save

echo "==> health check"
ok=0
for i in $(seq 1 20); do
  if curl -fsS "$HEALTH_URL" | grep -q '"status":"ok"'; then
    ok=1
    break
  fi
  sleep 1
done
if [[ "$ok" -ne 1 ]]; then
  echo "ERROR: health check failed"
  pm2 logs "$PM2_NAME" --lines 40 --nostream || true
  exit 1
fi

echo "==> deploy OK"
curl -fsS "$HEALTH_URL"
echo
