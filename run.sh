#!/usr/bin/env bash
# ZNU Drive public runner: local Node server + Cloudflare quick tunnel.
# No accounts needed. The trycloudflare.com link is TEMPORARY and changes
# every time this script restarts. Permanent hosting needs Omar's own
# account (see README). Token is fetched at runtime, never written to disk.
set -u
cd "$(dirname "$0")"
PORT="${PORT:-3080}"
export PORT
export STORAGE_CHAT_ID=6655764240
export ADMIN_PASSWORD="$(cat .admin-password)"
export TELEGRAM_BOT_TOKEN="$(python3 -c "import sys; sys.path.insert(0,'$HOME/workspace/znu-bot'); from bot_token import get_bot_token; print(get_bot_token())")"

mkdir -p logs
# Restart loop for the site server
(
  while true; do
    node server.js >> logs/server.log 2>&1
    echo "$(date) server exited, restarting in 3s" >> logs/server.log
    sleep 3
  done
) &
echo $! > logs/server.pid

sleep 2
# Restart loop for the tunnel; current public URL lands in logs/tunnel.log
while true; do
  ./bin/cloudflared tunnel --url "http://localhost:$PORT" >> logs/tunnel.log 2>&1
  echo "$(date) tunnel exited, restarting in 5s" >> logs/tunnel.log
  sleep 5
done
