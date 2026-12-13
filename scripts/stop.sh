#!/usr/bin/env bash
set -euo pipefail

print_usage() {
  printf 'Usage: bash scripts/stop.sh [--help]\n'
  printf '\n'
  printf 'Stops the ai-factory dashboard and daemon started by the\n'
  printf 'installer or updater, using the PID files in data/.\n'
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

STOPPED=0
for name in daemon web; do
  PID_FILE="data/$name.pid"
  if [ ! -f "$PID_FILE" ]; then
    printf '[skip] %s is not running (no PID file)\n' "$name"
    continue
  fi
  PID="$(cat "$PID_FILE")"
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$PID" 2>/dev/null || break
      sleep 0.5
    done
    if kill -0 "$PID" 2>/dev/null; then
      printf '[action needed] %s (PID %s) did not stop. Check: ps -p %s\n' "$name" "$PID" "$PID"
      continue
    fi
    printf '[ok] %s stopped (PID %s)\n' "$name" "$PID"
    STOPPED=1
  else
    printf '[skip] %s is not running (stale PID file)\n' "$name"
  fi
  rm -f "$PID_FILE"
done

if [ "$STOPPED" -eq 1 ]; then
  printf 'ai-factory stopped. Start it again with: bash scripts/start.sh\n'
else
  printf 'Nothing was running.\n'
fi
