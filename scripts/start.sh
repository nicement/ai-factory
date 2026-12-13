#!/usr/bin/env bash
set -euo pipefail

print_usage() {
  printf 'Usage: bash scripts/start.sh [--help]\n'
  printf '\n'
  printf 'Starts the ai-factory dashboard and daemon in the background,\n'
  printf 'using the operator token from FACTORY_OPERATOR_TOKEN or\n'
  printf 'data/operator-token. Already-running services are skipped.\n'
  printf '\n'
  printf 'Environment:\n'
  printf '  FACTORY_WEB_PORT  Dashboard port. Default: 8787\n'
}

if [ "${1:-}" = "--help" ]; then
  print_usage
  exit 0
fi
if [ $# -gt 0 ]; then
  printf 'Unknown option: %s\n' "$1"
  print_usage
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"
WEB_PORT="${FACTORY_WEB_PORT:-8787}"

OPERATOR_TOKEN="${FACTORY_OPERATOR_TOKEN:-}"
if [ -z "$OPERATOR_TOKEN" ] && [ -f data/operator-token ]; then
  OPERATOR_TOKEN="$(cat data/operator-token)"
fi
if [ -z "$OPERATOR_TOKEN" ]; then
  printf 'No operator token found. Run the installer first: bash scripts/install.sh\n'
  exit 1
fi

mkdir -p data logs
start_service() {
  local name="$1"
  local entry="$2"
  local pid_file="data/$name.pid"
  if [ -f "$pid_file" ] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    printf '[skip] %s is already running (PID %s)\n' "$name" "$(cat "$pid_file")"
    return 0
  fi
  FACTORY_OPERATOR_TOKEN="$OPERATOR_TOKEN" FACTORY_WEB_PORT="$WEB_PORT" nohup node "$entry" >> "logs/$name.log" 2>&1 &
  echo $! > "$pid_file"
  printf '[ok] %s started (PID %s, log: logs/%s.log)\n' "$name" "$(cat "$pid_file")" "$name"
}

start_service web app/web/server.ts
start_service daemon app/daemon/main.ts

DASHBOARD_UP=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if curl -s -o /dev/null "http://127.0.0.1:$WEB_PORT/"; then
    DASHBOARD_UP=1
    break
  fi
  sleep 0.5
done
if [ "$DASHBOARD_UP" -eq 1 ]; then
  printf '[ok] Dashboard is up at http://127.0.0.1:%s\n' "$WEB_PORT"
else
  printf '[action needed] Dashboard did not answer on port %s yet. Check the log: logs/web.log\n' "$WEB_PORT"
fi
if kill -0 "$(cat data/daemon.pid)" 2>/dev/null; then
  printf '[ok] Daemon is running\n'
else
  printf '[action needed] Daemon is not running. Check the log: logs/daemon.log\n'
fi
printf 'Stop the services with: bash scripts/stop.sh\n'
