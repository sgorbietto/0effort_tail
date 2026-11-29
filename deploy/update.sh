#!/bin/sh
# Updates a native install (deploy/tail-server.service): latest main, server dependencies, restart, health check.
# Run as root: sudo sh /home/tail/0effort_tail/deploy/update.sh
set -eu
APP=/home/tail/0effort_tail
PORT=8090
sudo -u tail git -C "$APP" pull --ff-only --quiet
sudo -u tail npm ci --prefix "$APP/server" --omit=dev --no-audit --no-fund --silent
systemctl restart tail-server
for i in $(seq 1 30); do
  if curl -fs -o /dev/null "http://127.0.0.1:$PORT/healthz"; then
    echo "tail-server: up at $(sudo -u tail git -C "$APP" log -1 --format='%h %s')"
    exit 0
  fi
  sleep 1
done
echo "tail-server: not answering on port $PORT; see journalctl -u tail-server" >&2
exit 1
