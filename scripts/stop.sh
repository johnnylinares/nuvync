#!/usr/bin/env bash
set -u

for sess in nuvync nuvync-tunnel; do
  if tmux has-session -t "$sess" 2>/dev/null; then
    tmux kill-session -t "$sess"
    echo "[Nuvync] Session '$sess' stopped."
  else
    echo "[Nuvync] Session '$sess' is not running."
  fi
done
