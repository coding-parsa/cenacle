#!/usr/bin/env bash
# Deploy cenacle to hermes-vps and commit the deployed tree there,
# so the harness repo on the server never drifts dirty (the board's
# dirty-base guard would otherwise refuse every merge).
set -euo pipefail

HOST="${1:-hermes-vps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

tar czf - --exclude=node_modules --exclude=.git -C "$ROOT" . |
  ssh -o BatchMode=yes "$HOST" '
    set -e
    rm -rf /opt/cenacle/src /opt/cenacle/test /opt/cenacle/docs
    tar xzf - -C /opt/cenacle
    chown -R root:root /opt/cenacle
    git config --global --add safe.directory /opt/cenacle
    cd /opt/cenacle
    if [ -n "$(git status --porcelain)" ]; then
      git add -A
      git commit -qm "deploy $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    fi
    systemctl restart cenacle
    sleep 3
    systemctl is-active cenacle
    curl -s 127.0.0.1:5190/api/health
    echo
  '
