#!/usr/bin/env bash
set -euo pipefail

Xvfb :99 -screen 0 1440x900x24 -nolisten tcp &

for _attempt in $(seq 1 100); do
  if xdpyinfo -display :99 >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

if ! xdpyinfo -display :99 >/dev/null 2>&1; then
  echo "Xvfb display :99 did not become ready" >&2
  exit 1
fi

x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -localhost &
websockify --web=/usr/share/novnc 6080 localhost:5900 &
exec node dist/browser/main.js
