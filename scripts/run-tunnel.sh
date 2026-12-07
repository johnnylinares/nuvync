#!/usr/bin/env bash
set -u

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"

if [ -f "$APP_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

PORT="${PORT:-7001}"
LOG_FILE="$APP_DIR/logs/tunnel.log"
URL_FILE="$APP_DIR/data/tunnel-url.txt"
mkdir -p "$APP_DIR/logs" "$APP_DIR/data"

while true; do
  if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 524288 ]; then
    tail -n 300 "$LOG_FILE" > "${LOG_FILE}.tmp" && mv "${LOG_FILE}.tmp" "$LOG_FILE"
  fi

  if [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] Starting named Cloudflare Tunnel for Nuvync..." | tee -a "$LOG_FILE"
    cloudflared tunnel --no-autoupdate --protocol http2 run --token "$CLOUDFLARE_TUNNEL_TOKEN" 2>&1 | tee -a "$LOG_FILE"
  else
    rm -f "$URL_FILE"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] Starting Cloudflare Quick Tunnel -> http://127.0.0.1:${PORT} ..." | tee -a "$LOG_FILE"
    cloudflared tunnel --no-autoupdate --protocol http2 --url "http://127.0.0.1:${PORT}" 2>&1 | while IFS= read -r line; do
      echo "$line"
      echo "$line" >> "$LOG_FILE"
      if [[ "$line" =~ (https://[a-zA-Z0-9-]+\.trycloudflare\.com) ]]; then
        TUNNEL_URL="${BASH_REMATCH[1]}"
        printf '%s\n' "$TUNNEL_URL" > "${URL_FILE}.tmp" && mv "${URL_FILE}.tmp" "$URL_FILE"
        echo "[$(date '+%Y-%m-%d %H:%M:%S')] Captured Quick Tunnel URL: $TUNNEL_URL" >> "$LOG_FILE"
      fi
    done
  fi

  echo "[$(date '+%Y-%m-%d %H:%M:%S')] cloudflared stopped. Restarting in 5s..." | tee -a "$LOG_FILE"
  sleep 5
done
