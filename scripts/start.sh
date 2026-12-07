#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"

if [ ! -f "$APP_DIR/.env" ]; then
  echo "Error: missing .env file in $APP_DIR (copy .env.example to .env first)"
  exit 1
fi

set -a
# shellcheck disable=SC1091
source "$APP_DIR/.env"
set +a

PORT="${PORT:-7001}"

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi

chmod +x "$APP_DIR/scripts/run-nuvync.sh" "$APP_DIR/scripts/run-tunnel.sh"

# Start or restart nuvync app session
if tmux has-session -t nuvync 2>/dev/null; then
  echo "[Nuvync] Restarting tmux session 'nuvync'..."
  tmux kill-session -t nuvync
fi
tmux new-session -d -s nuvync "$APP_DIR/scripts/run-nuvync.sh"

# Start or restart independent Cloudflare Tunnel session if cloudflared is installed
if command -v cloudflared >/dev/null 2>&1; then
  if tmux has-session -t nuvync-tunnel 2>/dev/null; then
    echo "[Nuvync] Restarting tmux session 'nuvync-tunnel'..."
    tmux kill-session -t nuvync-tunnel
  fi
  rm -f "$APP_DIR/data/tunnel-url.txt"
  tmux new-session -d -s nuvync-tunnel "$APP_DIR/scripts/run-tunnel.sh"
  echo "[Nuvync] Started tmux sessions: nuvync & nuvync-tunnel"

  if [ -z "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]; then
    echo -n "[Nuvync] Waiting for Cloudflare Quick Tunnel URL"
    for _ in $(seq 1 20); do
      if [ -s "$APP_DIR/data/tunnel-url.txt" ]; then
        TUNNEL_URL="$(cat "$APP_DIR/data/tunnel-url.txt")"
        echo ""
        echo "[Nuvync] Public Manifest: ${TUNNEL_URL}/manifest.json"
        echo "[Nuvync] Public Status:   ${TUNNEL_URL}/"
        exit 0
      fi
      echo -n "."
      sleep 1
    done
    echo ""
    echo "[Nuvync] Tunnel still connecting. Run ./scripts/status.sh in a few seconds."
  elif [ -n "${PUBLIC_URL:-}" ]; then
    echo "[Nuvync] Public Manifest: ${PUBLIC_URL%/}/manifest.json"
  fi
else
  echo "[Nuvync] Started tmux session 'nuvync' (cloudflared not found, local only)."
fi
