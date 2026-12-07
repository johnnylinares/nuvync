#!/usr/bin/env bash
set -u

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"

# Load project .env explicitly so shared tmux env vars (e.g. PORT from another app) cannot override it
if [ -f "$APP_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

LOG_FILE="$APP_DIR/logs/nuvync.log"
mkdir -p "$APP_DIR/logs"

while true; do
  if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 524288 ]; then
    tail -n 300 "$LOG_FILE" > "${LOG_FILE}.tmp" && mv "${LOG_FILE}.tmp" "$LOG_FILE"
  fi

  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Starting Nuvync..." | tee -a "$LOG_FILE"
  node --max-old-space-size=128 "$APP_DIR/src/server.js" 2>&1 | tee -a "$LOG_FILE"
  EXIT_CODE=${PIPESTATUS[0]}
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Nuvync exited (code $EXIT_CODE). Restarting in 3s..." | tee -a "$LOG_FILE"
  sleep 3
done
