# deploy — shipping to hermes-vps

## Purpose
`deploy.sh` ships this tree to /opt/pidesk-mini, commits the deployed
tree there (so the board's dirty-base guard never blocks merges), and
restarts the service.

## Policies
- Never touch the old pi-desk.service; this app serves c.codingparsa.com
  on 127.0.0.1:5190 behind nginx basic auth.
- The main bot lives in /opt/pidesk-mini itself (its install folder).
