#!/usr/bin/env bash
set -u

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="7001"
PUBLIC_URL=""
if [ -f "$APP_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
  PORT="${PORT:-7001}"
fi

echo "=== Nuvync Status ==="
for sess in nuvync nuvync-tunnel; do
  if tmux has-session -t "$sess" 2>/dev/null; then
    echo "  tmux [$sess]: RUNNING"
  else
    echo "  tmux [$sess]: STOPPED"
  fi
done

if [ -n "${PUBLIC_URL:-}" ]; then
  echo "  Public Manifest: ${PUBLIC_URL%/}/manifest.json"
elif [ -s "$APP_DIR/data/tunnel-url.txt" ]; then
  echo "  Public Manifest: $(cat "$APP_DIR/data/tunnel-url.txt")/manifest.json"
fi

curl -fsS "http://127.0.0.1:${PORT}/health" 2>/dev/null && echo "" || echo "  HTTP Health: UNREACHABLE"
