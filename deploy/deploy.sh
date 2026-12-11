#!/usr/bin/env bash
# Deploy pidesk-mini to hermes-vps and commit the deployed tree there,
# so the harness repo on the server never drifts dirty (the board's
# dirty-base guard would otherwise refuse every merge).
set -euo pipefail

HOST="${1:-hermes-vps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

tar czf - --exclude=node_modules --exclude=.git -C "$ROOT" . |
  ssh -o BatchMode=yes "$HOST" '
    set -e
    rm -rf /opt/pidesk-mini/src /opt/pidesk-mini/test /opt/pidesk-mini/docs
    tar xzf - -C /opt/pidesk-mini
    chown -R root:root /opt/pidesk-mini
    git config --global --add safe.directory /opt/pidesk-mini
    cd /opt/pidesk-mini
    if [ -n "$(git status --porcelain)" ]; then
      git add -A
      git commit -qm "deploy $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    fi
    systemctl restart pidesk-mini
    sleep 3
    systemctl is-active pidesk-mini
    curl -s 127.0.0.1:5190/api/health
    echo
  '
