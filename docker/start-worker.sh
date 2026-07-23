#!/usr/bin/env bash
set -euo pipefail

Xvfb :98 -screen 0 1440x900x24 -nolisten tcp &

for _attempt in $(seq 1 100); do
  if xdpyinfo -display :98 >/dev/null 2>&1; then
    export DISPLAY=:98
    exec node dist/worker/main.js
  fi
  sleep 0.1
done

echo "Xvfb display :98 did not become ready" >&2
exit 1
