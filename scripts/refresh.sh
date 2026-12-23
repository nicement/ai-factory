#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
SKIP_TESTS=0
NO_PULL=0
DRAIN_TIMEOUT=120

print_usage() {
  printf 'Usage: bash scripts/refresh.sh [--no-pull] [--dry-run] [--skip-tests] [--drain-timeout=SECONDS] [--help]\n'
  printf '\n'
  printf 'Updates ai-factory and restarts it with no dashboard downtime:\n'
  printf 'pulls the latest code, verifies tests and types, backs up\n'
  printf 'the database, applies migrations, then swaps the\n'
  printf 'dashboard blue-green on the same port and restarts the daemon\n'
  printf 'after draining its current loop. The database is changed only\n'
  printf 'after verification and a migration rehearsal on a copy pass.\n'
  printf '\n'
  printf 'Options:\n'
  printf '  --no-pull            Restart only, do not pull new code.\n'
  printf '  --dry-run            Show incoming commits, change nothing.\n'
  printf '  --skip-tests         Skip test and typecheck verification.\n'
  printf '  --drain-timeout=N    Seconds to wait for the daemon to finish\n'
  printf '                       its current loop. Default: 120.\n'
  printf '  --help               Print this help.\n'
  printf '\n'
  printf 'Environment:\n'
  printf '  FACTORY_WEB_PORT  Dashboard port. Default: 8787\n'
}

say() {
  printf '%s\n' "$1"
}

step() {
  printf '\n==> %s\n' "$1"
}

ok_msg() {
  printf '[ok] %s\n' "$1"
}

warn_msg() {
  printf '[action needed] %s\n' "$1"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --skip-tests)
      SKIP_TESTS=1
      ;;
    --no-pull)
      NO_PULL=1
      ;;
    --drain-timeout=*)
      DRAIN_TIMEOUT="${1#--drain-timeout=}"
      case "$DRAIN_TIMEOUT" in
        ''|*[!0-9]*)
          printf 'Invalid drain timeout: %s\n' "$DRAIN_TIMEOUT"
          exit 1
          ;;
      esac
      ;;
    --help)
      print_usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1"
      print_usage
      exit 1
      ;;
  esac
  shift
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"
WEB_PORT="${FACTORY_WEB_PORT:-8787}"

OPERATOR_TOKEN="${FACTORY_OPERATOR_TOKEN:-}"
if [ -z "$OPERATOR_TOKEN" ] && [ -f data/operator-token ]; then
  OPERATOR_TOKEN="$(cat data/operator-token)"
fi

if [ "$NO_PULL" -eq 0 ]; then
  if [ ! -d .git ]; then
    printf 'Not a git checkout: %s\n' "$REPO_DIR"
    printf 'Use --no-pull to restart only, or clone the repository first.\n'
    exit 1
  fi
  OLD_HEAD="$(git rev-parse HEAD)"
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"

  step 'Local changes'
  CHANGES="$(git status --porcelain --untracked-files=no)"
  if [ -n "$CHANGES" ]; then
    if [ -z "$(git diff --numstat)" ] && [ -z "$(git diff --cached --numstat)" ]; then
      say 'Only file-mode changes found. Resetting them before updating.'
      if [ "$DRY_RUN" -eq 0 ]; then
        git checkout -- .
      fi
    else
      printf 'Local changes would be overwritten by the update:\n%s\n' "$CHANGES"
      printf 'Commit or stash them first, then run this script again.\n'
      exit 1
    fi
  else
    ok_msg 'Working tree is clean'
  fi

  step 'Fetch'
  git fetch --tags origin
  LATEST_TAG="$(git tag --list 'v*' --sort=-v:refname | head -n 1)"
  TARGET="${LATEST_TAG:-origin/$BRANCH}"
  INCOMING="$(git log --oneline "HEAD..$TARGET" || true)"
  if [ -z "$INCOMING" ]; then
    ok_msg "Already up to date at $(git rev-parse --short HEAD). Restarting services only."
    NO_PULL=1
  else
    say 'Incoming commits:'
    printf '%s\n' "$INCOMING"
    if [ "$DRY_RUN" -eq 1 ]; then
      say '[dry-run] Would pull, verify, and restart with no dashboard downtime.'
      exit 0
    fi

    step 'Pull'
    git merge --ff-only "$TARGET"
    NEW_HEAD="$(git rev-parse HEAD)"
    ok_msg "Updated $(git rev-parse --short "$OLD_HEAD") -> $(git rev-parse --short "$NEW_HEAD")"

    lockfile_changed() {
      git diff --name-only "$OLD_HEAD" "$NEW_HEAD" | grep -qx 'package-lock.json'
    }

    roll_back() {
      printf '%s Rolling back to %s.\n' "$1" "$(git rev-parse --short "$OLD_HEAD")"
      git reset --hard "$OLD_HEAD"
      if lockfile_changed; then
        npm ci || warn_msg 'npm ci failed after the rollback. Run it again before restarting.'
      fi
    }

    step 'Dependencies'
    if lockfile_changed; then
      say 'Lockfile changed. Reinstalling dependencies.'
      if ! npm ci; then
        roll_back 'Dependency install failed.'
        printf 'The database was not changed and running services were left untouched.\n'
        exit 1
      fi
    else
      say 'Lockfile unchanged. Dependencies are not reinstalled.'
    fi

    step 'Verification'
    if [ "$SKIP_TESTS" -eq 1 ]; then
      warn_msg 'Verification skipped (--skip-tests).'
    else
      if npm test && npm run typecheck; then
        ok_msg 'Tests and type check pass'
      else
        roll_back 'Verification failed.'
        printf 'The database was not changed and running services were left untouched.\n'
        exit 1
      fi
    fi

    step 'Database backup and migration'
    DB_FILE="${FACTORY_DB_PATH:-data/factory.db}"
    if [ -f "$DB_FILE" ]; then
      BACKUP_FILE="backups/factory-$(date +%Y%m%d-%H%M%S).db"
      if ! node scripts/backup.ts "$BACKUP_FILE"; then
        roll_back 'Database backup failed.'
        printf 'The database was not changed and running services were left untouched.\n'
        exit 1
      fi
      ok_msg "Database backed up to $BACKUP_FILE"
      REHEARSAL_FILE="$BACKUP_FILE.rehearsal"
      cp "$BACKUP_FILE" "$REHEARSAL_FILE"
      REHEARSAL_OK=1
      FACTORY_DB_PATH="$REHEARSAL_FILE" npm run migrate || REHEARSAL_OK=0
      rm -f "$REHEARSAL_FILE" "$REHEARSAL_FILE-wal" "$REHEARSAL_FILE-shm"
      if [ "$REHEARSAL_OK" -eq 0 ]; then
        roll_back 'Migration failed on a copy of the database.'
        printf 'The database was not changed and running services were left untouched.\n'
        exit 1
      fi
      if ! npm run migrate; then
        roll_back 'Migration failed.'
        printf 'The database may be partly migrated. The copy from before the migration is %s.\n' "$BACKUP_FILE"
        printf 'Stop the services with scripts/stop.sh before restoring it.\n'
        exit 1
      fi
      ok_msg 'Migrations applied'
    else
      say 'No database yet. The dashboard creates it on start.'
    fi
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  say '[dry-run] Would restart the dashboard blue-green and drain-restart the daemon.'
  exit 0
fi

mkdir -p data logs

dashboard_up() {
  curl -s -o /dev/null "http://127.0.0.1:$WEB_PORT/"
}

wait_dashboard() {
  local tries=0
  while [ "$tries" -lt 20 ]; do
    if dashboard_up; then
      return 0
    fi
    sleep 0.5
    tries=$((tries + 1))
  done
  return 1
}

start_web() {
  FACTORY_OPERATOR_TOKEN="$OPERATOR_TOKEN" FACTORY_WEB_PORT="$WEB_PORT" nohup node app/web/server.ts >> logs/web.log 2>&1 &
  echo $!
}

step 'Dashboard blue-green swap'
listener_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null || true
  fi
}
OLD_WEB_PIDS=""
if [ -f data/web.pid ] && kill -0 "$(cat data/web.pid)" 2>/dev/null; then
  OLD_WEB_PIDS="$(cat data/web.pid)"
fi
for pid in $(listener_pids); do
  case " $OLD_WEB_PIDS " in
    *" $pid "*) ;;
    *) OLD_WEB_PIDS="${OLD_WEB_PIDS:+$OLD_WEB_PIDS }$pid" ;;
  esac
done
stop_old_web() {
  for pid in $OLD_WEB_PIDS; do
    kill "$pid" 2>/dev/null || true
  done
  for pid in $OLD_WEB_PIDS; do
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
  done
}
if [ -z "$OLD_WEB_PIDS" ]; then
  NEW_WEB_PID="$(start_web)"
  echo "$NEW_WEB_PID" > data/web.pid
  if wait_dashboard && kill -0 "$NEW_WEB_PID" 2>/dev/null; then
    ok_msg "Dashboard started at http://127.0.0.1:$WEB_PORT (PID $NEW_WEB_PID)"
  else
    warn_msg "Dashboard did not answer on port $WEB_PORT yet. Check the log: logs/web.log"
  fi
else
  NEW_WEB_PID="$(start_web)"
  sleep 2
  if kill -0 "$NEW_WEB_PID" 2>/dev/null && dashboard_up; then
    stop_old_web
    echo "$NEW_WEB_PID" > data/web.pid
    ok_msg "Dashboard swapped with no downtime (PID $OLD_WEB_PIDS -> $NEW_WEB_PID)"
  else
    say 'New dashboard could not bind alongside the old one. Falling back to a fast swap.'
    say 'macOS does not support reusePort, so the dashboard swaps with a few seconds of downtime.'
    kill "$NEW_WEB_PID" 2>/dev/null || true
    stop_old_web
    NEW_WEB_PID="$(start_web)"
    echo "$NEW_WEB_PID" > data/web.pid
    if wait_dashboard && kill -0 "$NEW_WEB_PID" 2>/dev/null; then
      ok_msg "Dashboard restarted at http://127.0.0.1:$WEB_PORT (PID $NEW_WEB_PID)"
    else
      warn_msg "Dashboard did not answer on port $WEB_PORT yet. Check the log: logs/web.log"
    fi
  fi
fi

step 'Daemon drain and restart'
if [ -f data/daemon.pid ] && kill -0 "$(cat data/daemon.pid)" 2>/dev/null; then
  OLD_DAEMON_PID="$(cat data/daemon.pid)"
  kill "$OLD_DAEMON_PID"
  WAITED=0
  while kill -0 "$OLD_DAEMON_PID" 2>/dev/null && [ "$WAITED" -lt "$DRAIN_TIMEOUT" ]; do
    sleep 1
    WAITED=$((WAITED + 1))
  done
  if kill -0 "$OLD_DAEMON_PID" 2>/dev/null; then
    warn_msg "Daemon did not drain within ${DRAIN_TIMEOUT}s. Force-stopping; interrupted goals resume on start."
    kill -9 "$OLD_DAEMON_PID"
    sleep 1
  else
    ok_msg "Daemon drained and stopped (PID $OLD_DAEMON_PID, waited ${WAITED}s)"
  fi
fi
FACTORY_OPERATOR_TOKEN="$OPERATOR_TOKEN" FACTORY_WEB_PORT="$WEB_PORT" nohup node app/daemon/main.ts >> logs/daemon.log 2>&1 &
echo $! > data/daemon.pid
sleep 2
if kill -0 "$(cat data/daemon.pid)" 2>/dev/null; then
  ok_msg "Daemon started (PID $(cat data/daemon.pid), log: logs/daemon.log)"
else
  warn_msg 'Daemon is not running. Check the log: logs/daemon.log'
fi

printf '\n'
say "Done. Dashboard: http://127.0.0.1:$WEB_PORT"
say 'Stop the services with: bash scripts/stop.sh'
