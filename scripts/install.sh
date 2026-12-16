#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
WITH_TAILSCALE=0
WITH_SKILLS=0
START_SERVICES=1
OPERATOR_TOKEN=""
SERVICES_STARTED=0
MODEL_PROFILE=""
MODEL_PLANNER=""
MODEL_IMPLEMENT=""
MODEL_FIX=""
MODEL_REVIEW=""
MODEL_VERIFY=""
FAILURES=0
REPO_DIR=""
MANUAL_STEPS=()

print_usage() {
  printf 'Usage: bash scripts/install.sh [--dry-run] [--no-start] [--with-tailscale] [--with-skills] [--model-profile=balanced|quality|savings|custom] [--help]\n'
  printf '\n'
  printf 'Installs and onboards ai-factory on macOS, one command at a time.\n'
  printf 'Everything already installed is skipped. Nothing is installed twice.\n'
  printf 'Logins are checked, never fixed automatically.\n'
  printf 'Launchd is never installed by this script.\n'
  printf 'When onboarding finishes, the dashboard and daemon are started\n'
  printf 'in the background and the dashboard is opened, unless --no-start.\n'
  printf '\n'
  printf 'Options:\n'
  printf '  --dry-run         Print what would be done, install nothing.\n'
  printf '  --no-start        Install and verify only. Do not start the\n'
  printf '                    dashboard or daemon at the end.\n'
  printf '  --with-tailscale  Also set up Tailscale access to the dashboard.\n'
  printf '                    The dashboard stays bound to 127.0.0.1 and is\n'
  printf '                    exposed only inside the tailnet via tailscale serve.\n'
  printf '  --with-skills     Also install Claude Code skills from skills/.\n'
  printf '                    Copies each skills/<name>/ except _template into\n'
  printf '                    ~/.claude/skills/<name>/. See skills/README.md.\n'
  printf '  --model-profile=  Model profile for the daemon: balanced\n'
  printf '                    (recommended), quality, savings, or custom.\n'
  printf '                    With custom, the installer asks for a model\n'
  printf '                    per role, or use --model-<role>=opus|sonnet|\n'
  printf '                    haiku flags with it. When the flag is absent\n'
  printf '                    and stdin is a terminal, the installer asks.\n'
  printf '                    Otherwise the built-in balanced defaults apply\n'
  printf '                    and nothing is written. See\n'
  printf '                    docs/agent/models.md.\n'
  printf '  --help            Print this help.\n'
  printf '\n'
  printf 'Environment:\n'
  printf '  AI_FACTORY_DIR     Install directory. Default: /Users/Shared/factory/app\n'
  printf '  FACTORY_WEB_PORT   Dashboard port. Default: 8787\n'
  printf '  TAILSCALE_AUTHKEY  Auth key from the Tailscale admin console.\n'
  printf '                     Only used with --with-tailscale, when Tailscale\n'
  printf '                     is not connected yet. The key is never printed\n'
  printf '                     or stored by this script.\n'
}

say() {
  printf '%s\n' "$1"
}

step() {
  printf '\n==> %s\n' "$1"
}

skip_msg() {
  printf '[skip] %s\n' "$1"
}

ok_msg() {
  printf '[ok] %s\n' "$1"
}

warn_msg() {
  printf '[action needed] %s\n' "$1"
}

fail_msg() {
  printf '[fail] %s\n' "$1"
}

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: %s\n' "$*"
    return 0
  fi
  "$@"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --no-start)
      START_SERVICES=0
      ;;
    --with-tailscale)
      WITH_TAILSCALE=1
      ;;
    --with-skills)
      WITH_SKILLS=1
      ;;
    --model-profile=*)
      MODEL_PROFILE="${1#--model-profile=}"
      case "$MODEL_PROFILE" in
        balanced|quality|savings|custom)
          ;;
        *)
          printf 'Unknown model profile: %s (use balanced, quality, savings, or custom)\n' "$MODEL_PROFILE"
          print_usage
          exit 1
          ;;
      esac
      ;;
    --model-*=*)
      MODEL_ROLE="${1%%=*}"
      MODEL_ROLE="${MODEL_ROLE#--model-}"
      MODEL_VALUE="${1#*=}"
      case "$MODEL_ROLE" in
        planner|implement|fix|review|verify)
          ;;
        *)
          printf 'Unknown model flag: %s\n' "$1"
          print_usage
          exit 1
          ;;
      esac
      case "$MODEL_VALUE" in
        opus|sonnet|haiku)
          ;;
        *)
          printf 'Unknown model: %s (use opus, sonnet, or haiku)\n' "$MODEL_VALUE"
          print_usage
          exit 1
          ;;
      esac
      case "$MODEL_ROLE" in
        planner) MODEL_PLANNER="$MODEL_VALUE" ;;
        implement) MODEL_IMPLEMENT="$MODEL_VALUE" ;;
        fix) MODEL_FIX="$MODEL_VALUE" ;;
        review) MODEL_REVIEW="$MODEL_VALUE" ;;
        verify) MODEL_VERIFY="$MODEL_VALUE" ;;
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

if [ "$(uname -s)" != "Darwin" ]; then
  printf 'This installer only runs on macOS. Detected OS: %s\n' "$(uname -s)"
  printf 'Run it on a Mac instead.\n'
  exit 1
fi

say 'ai-factory installer. macOS only. Already-installed steps are skipped.'

step 'Homebrew'
if command -v brew >/dev/null 2>&1; then
  skip_msg "Homebrew is already installed: $(brew --version | head -n 1)"
else
  say 'Homebrew is missing. The official Homebrew installer will now run.'
  say 'It installs Homebrew and may ask for your password.'
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"\n'
  else
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    if [ -x /opt/homebrew/bin/brew ]; then
      eval "$(/opt/homebrew/bin/brew shellenv)"
    elif [ -x /usr/local/bin/brew ]; then
      eval "$(/usr/local/bin/brew shellenv)"
    fi
    ok_msg 'Homebrew installed'
  fi
fi

node_major() {
  node --version 2>/dev/null | sed 's/^v//; s/\..*//'
}

step 'Node.js 24 or later'
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node_major)"
  if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -ge 24 ] 2>/dev/null; then
    skip_msg "Node $(node --version) is already installed"
  else
    say "Node $(node --version) is too old. Installing Node 24 with Homebrew."
    run_cmd brew install node@24
    run_cmd brew link --overwrite --force node@24
  fi
else
  say 'Node is missing. Installing Node 24 with Homebrew.'
  run_cmd brew install node@24
  run_cmd brew link --overwrite --force node@24
fi
if [ "$DRY_RUN" -eq 0 ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_MAJOR="$(node_major)"
    if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -ge 24 ] 2>/dev/null; then
      ok_msg "Node $(node --version)"
    else
      fail_msg "Node is still below 24 after install: $(node --version)"
      FAILURES=1
    fi
  else
    fail_msg 'Node is still missing after install.'
    FAILURES=1
  fi
fi

ensure_brew_tool() {
  step "$1"
  if command -v "$1" >/dev/null 2>&1; then
    skip_msg "$1 is already installed"
    return 0
  fi
  say "$1 is missing. Installing with Homebrew."
  run_cmd brew install "$2"
}

ensure_brew_tool git git
ensure_brew_tool gh gh

step 'Claude Code CLI'
if command -v claude >/dev/null 2>&1; then
  skip_msg "Claude Code is already installed: $(claude --version 2>/dev/null || true)"
else
  say 'Claude Code is missing. Installing with the official native installer from Anthropic.'
  say 'The npm package @anthropic-ai/claude-code is deprecated by Anthropic, so this script does not use it.'
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: curl -fsSL https://claude.ai/install.sh | bash\n'
  else
    curl -fsSL https://claude.ai/install.sh | bash
    ok_msg 'Claude Code installed'
  fi
fi

step 'Optional provider CLIs'
if command -v codex >/dev/null 2>&1; then
  skip_msg "Codex CLI is already installed: $(codex --version 2>/dev/null || true)"
else
  say 'Codex CLI is optional. To enable the Codex provider, run: npm install -g @openai/codex'
  MANUAL_STEPS+=('Optional: install Codex CLI (npm install -g @openai/codex) and run: codex login')
fi
if command -v gemini >/dev/null 2>&1; then
  skip_msg "Gemini CLI is already installed: $(gemini --version 2>/dev/null || true)"
else
  say 'Gemini CLI is optional. To enable the Gemini provider, run: npm install -g @google/gemini-cli'
  MANUAL_STEPS+=('Optional: install Gemini CLI (npm install -g @google/gemini-cli) and run: gemini')
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -f "$SCRIPT_DIR/package.json" ] && [ -f "$SCRIPT_DIR/app/daemon/main.ts" ]; then
  REPO_DIR="$SCRIPT_DIR"
else
  REPO_DIR="${AI_FACTORY_DIR:-/Users/Shared/factory/app}"
fi

step 'Repository'
if [ -f "$REPO_DIR/package.json" ] && [ -f "$REPO_DIR/app/daemon/main.ts" ]; then
  skip_msg "Repository already exists at $REPO_DIR"
elif [ -d "$REPO_DIR" ]; then
  fail_msg "Directory $REPO_DIR exists but is not an ai-factory checkout. Move it aside or set AI_FACTORY_DIR."
  exit 1
else
  say "Cloning ai-factory to $REPO_DIR."
  run_cmd git clone https://github.com/nicement/ai-factory.git "$REPO_DIR"
fi

step 'Project dependencies'
if [ -d "$REPO_DIR/node_modules" ]; then
  skip_msg 'node_modules already exists. Dependencies are not reinstalled.'
elif [ -f "$REPO_DIR/package-lock.json" ]; then
  run_cmd npm ci --prefix "$REPO_DIR"
else
  run_cmd npm install --prefix "$REPO_DIR"
fi

step 'Data directories'
for subdir in data data/transcripts backups logs; do
  if [ -d "$REPO_DIR/$subdir" ]; then
    skip_msg "$subdir already exists"
  else
    run_cmd mkdir -p "$REPO_DIR/$subdir"
    if [ "$DRY_RUN" -eq 0 ]; then
      ok_msg "Created $subdir"
    fi
  fi
done
for subdir in data data/transcripts backups; do
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: chmod 700 %s\n' "$REPO_DIR/$subdir"
  else
    chmod 700 "$REPO_DIR/$subdir"
  fi
done

ask_model() {
  local role="$1"
  local def="$2"
  local answer=""
  while true; do
    printf 'Model for %s [opus/sonnet/haiku, default %s]: ' "$role" "$def" >&2
    read -r answer || answer=""
    if [ -z "$answer" ]; then
      answer="$def"
    fi
    case "$answer" in
      opus|sonnet|haiku)
        printf '%s' "$answer"
        return 0
        ;;
      *)
        printf 'Invalid model: %s. Use opus, sonnet, or haiku.\n' "$answer" >&2
        ;;
    esac
  done
}

prompt_custom_models() {
  if [ -z "$MODEL_PLANNER" ]; then MODEL_PLANNER="$(ask_model planner sonnet)"; fi
  if [ -z "$MODEL_IMPLEMENT" ]; then MODEL_IMPLEMENT="$(ask_model implement sonnet)"; fi
  if [ -z "$MODEL_FIX" ]; then MODEL_FIX="$(ask_model fix haiku)"; fi
  if [ -z "$MODEL_REVIEW" ]; then MODEL_REVIEW="$(ask_model review sonnet)"; fi
  if [ -z "$MODEL_VERIFY" ]; then MODEL_VERIFY="$(ask_model verify haiku)"; fi
  SEED_ARGS=(--profile=custom --model-planner="$MODEL_PLANNER" --model-implement="$MODEL_IMPLEMENT" --model-fix="$MODEL_FIX" --model-review="$MODEL_REVIEW" --model-verify="$MODEL_VERIFY")
}

step 'Model profile'
SEED_ARGS=()
if [ -z "$MODEL_PROFILE" ] && [ -n "$MODEL_PLANNER$MODEL_IMPLEMENT$MODEL_FIX$MODEL_REVIEW$MODEL_VERIFY" ]; then
  MODEL_PROFILE="custom"
fi
if [ -n "$MODEL_PROFILE" ]; then
  say "Model profile: $MODEL_PROFILE"
  if [ "$MODEL_PROFILE" = "custom" ]; then
    prompt_custom_models
  else
    SEED_ARGS=("$MODEL_PROFILE")
    if [ -n "$MODEL_PLANNER" ]; then SEED_ARGS+=(--model-planner="$MODEL_PLANNER"); fi
    if [ -n "$MODEL_IMPLEMENT" ]; then SEED_ARGS+=(--model-implement="$MODEL_IMPLEMENT"); fi
    if [ -n "$MODEL_FIX" ]; then SEED_ARGS+=(--model-fix="$MODEL_FIX"); fi
    if [ -n "$MODEL_REVIEW" ]; then SEED_ARGS+=(--model-review="$MODEL_REVIEW"); fi
    if [ -n "$MODEL_VERIFY" ]; then SEED_ARGS+=(--model-verify="$MODEL_VERIFY"); fi
  fi
elif [ ! -t 0 ]; then
  skip_msg 'No model profile chosen (not interactive). Built-in balanced defaults apply and nothing is written.'
  say "Apply a profile later with: (cd $REPO_DIR && node scripts/seed-models.ts <balanced|quality|savings|custom>)"
else
  say 'Choose a model profile for the daemon:'
  say '  1) balanced (recommended): planner/implement/review sonnet, fix/verify haiku'
  say '  2) quality: planner/implement/review opus, fix/verify sonnet'
  say '  3) savings: implement haiku, the rest as balanced (review stays sonnet)'
  say '  4) custom: pick a model per role'
  printf 'Enter 1, 2, 3 or 4 [1]: '
  read -r PROFILE_CHOICE || PROFILE_CHOICE=""
  case "$PROFILE_CHOICE" in
    2) MODEL_PROFILE="quality" ;;
    3) MODEL_PROFILE="savings" ;;
    4) MODEL_PROFILE="custom" ;;
    *) MODEL_PROFILE="balanced" ;;
  esac
  say "Model profile: $MODEL_PROFILE"
  if [ "$MODEL_PROFILE" = "custom" ]; then
    prompt_custom_models
  else
    SEED_ARGS=("$MODEL_PROFILE")
  fi
fi
if [ -n "$MODEL_PROFILE" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: (cd %s && node scripts/seed-models.ts %s)\n' "$REPO_DIR" "${SEED_ARGS[*]}"
  elif (cd "$REPO_DIR" && node scripts/seed-models.ts "${SEED_ARGS[@]}"); then
    ok_msg "Model profile $MODEL_PROFILE applied"
  else
    warn_msg "Model profile could not be applied. Apply it later with: (cd $REPO_DIR && node scripts/seed-models.ts ${SEED_ARGS[*]})"
    MANUAL_STEPS+=("Apply the model profile later: (cd $REPO_DIR && node scripts/seed-models.ts ${SEED_ARGS[*]})")
  fi
fi

step 'Verification'
if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] would run: npm test\n'
  printf '[dry-run] would run: npm run typecheck\n'
else
  if (cd "$REPO_DIR" && npm test); then
    ok_msg 'Tests pass'
  else
    fail_msg 'Tests failed. Fix the failures before using the factory.'
    FAILURES=1
  fi
  if (cd "$REPO_DIR" && npm run typecheck); then
    ok_msg 'Type check passes'
  else
    fail_msg 'Type check failed.'
    FAILURES=1
  fi
fi

step 'Logins (checked, never fixed automatically)'
if gh auth status >/dev/null 2>&1; then
  ok_msg 'GitHub CLI is logged in'
else
  warn_msg 'GitHub CLI is not logged in. Run: gh auth login'
  MANUAL_STEPS+=('Log in to GitHub: gh auth login')
fi
if claude auth status >/dev/null 2>&1; then
  ok_msg 'Claude Code is logged in'
else
  warn_msg 'Claude Code login was not confirmed. Run: claude auth login'
  MANUAL_STEPS+=('Log in to Claude Code: claude auth login (or claude setup-token for a token-based setup)')
fi
TOKEN_FILE="$REPO_DIR/data/operator-token"
if [ -n "${FACTORY_OPERATOR_TOKEN:-}" ]; then
  OPERATOR_TOKEN="$FACTORY_OPERATOR_TOKEN"
  ok_msg 'FACTORY_OPERATOR_TOKEN is set in the environment'
elif [ -f "$TOKEN_FILE" ] && [ "$(wc -c < "$TOKEN_FILE" | tr -d ' ')" -ge 32 ]; then
  OPERATOR_TOKEN="$(cat "$TOKEN_FILE")"
  ok_msg "Operator token found in $TOKEN_FILE"
elif [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] would generate an operator token and store it in %s (mode 600)\n' "$TOKEN_FILE"
else
  if command -v openssl >/dev/null 2>&1; then
    OPERATOR_TOKEN="$(openssl rand -hex 32)"
  else
    OPERATOR_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  fi
  (umask 077 && printf '%s' "$OPERATOR_TOKEN" > "$TOKEN_FILE")
  chmod 600 "$TOKEN_FILE"
  ok_msg "Operator token generated and stored in $TOKEN_FILE (mode 600)"
fi

step 'Owner setup (Claude account, factory, repository)'
if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] would run: (cd %s && node scripts/seed-owner.ts)\n' "$REPO_DIR"
elif (cd "$REPO_DIR" && node scripts/seed-owner.ts); then
  ok_msg 'Owner account, factory and repository are registered'
else
  warn_msg 'Owner setup could not read the Claude account. After logging in, run: (cd '"$REPO_DIR"' && node scripts/seed-owner.ts)'
  MANUAL_STEPS+=("Register the owner account, factory and repository: (cd $REPO_DIR && node scripts/seed-owner.ts)")
fi

WEB_PORT="${FACTORY_WEB_PORT:-8787}"
TAILSCALE_CONNECTED=0
TAILSCALE_SERVING=0

step 'Tailscale (optional, --with-tailscale only)'
if [ "$WITH_TAILSCALE" -eq 0 ]; then
  skip_msg 'Tailscale setup is off. Run with --with-tailscale to expose the dashboard inside the tailnet.'
else
  if command -v tailscale >/dev/null 2>&1; then
    skip_msg 'Tailscale is already installed'
  else
    say 'Tailscale is missing. Installing with Homebrew.'
    run_cmd brew install --cask tailscale
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: tailscale status\n'
    printf '[dry-run] would run: tailscale up --authkey="$TAILSCALE_AUTHKEY" (only when TAILSCALE_AUTHKEY is set and Tailscale is not connected)\n'
    printf '[dry-run] would run: tailscale serve --bg http://127.0.0.1:%s\n' "$WEB_PORT"
    printf '[dry-run] would run: tailscale serve status\n'
  else
    if tailscale status >/dev/null 2>&1; then
      ok_msg 'Tailscale is connected'
      TAILSCALE_CONNECTED=1
    elif [ -n "${TAILSCALE_AUTHKEY:-}" ]; then
      say 'TAILSCALE_AUTHKEY was provided. Logging in with it. The key itself is never printed.'
      if tailscale up --authkey="$TAILSCALE_AUTHKEY"; then
        ok_msg 'Tailscale is connected'
        TAILSCALE_CONNECTED=1
      else
        fail_msg 'Tailscale login failed.'
        MANUAL_STEPS+=('Connect Tailscale: tailscale up (or tailscale up --authkey=... with an auth key from the Tailscale admin console)')
      fi
    else
      warn_msg 'Tailscale is not connected. Run: tailscale up'
      MANUAL_STEPS+=('Connect Tailscale: tailscale up (or tailscale up --authkey=... with an auth key from the Tailscale admin console)')
    fi
    if [ "$TAILSCALE_CONNECTED" -eq 1 ]; then
      if tailscale serve status 2>/dev/null | grep -q "$WEB_PORT"; then
        skip_msg "tailscale serve is already serving the dashboard on port $WEB_PORT"
        TAILSCALE_SERVING=1
      else
        say "Exposing the dashboard inside the tailnet with tailscale serve on port $WEB_PORT."
        if tailscale serve --bg "http://127.0.0.1:$WEB_PORT"; then
          ok_msg 'tailscale serve is running'
          TAILSCALE_SERVING=1
        else
          fail_msg 'tailscale serve failed.'
          MANUAL_STEPS+=("Expose the dashboard: tailscale serve --bg http://127.0.0.1:$WEB_PORT")
        fi
      fi
    fi
    if [ "$TAILSCALE_SERVING" -eq 1 ]; then
      if tailscale serve status >/dev/null 2>&1; then
        ok_msg 'tailscale serve status is available'
        tailscale serve status
      fi
      if TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n 1)"; then
        if [ -n "$TAILSCALE_IP" ]; then
          say "Dashboard tailnet address: https://$TAILSCALE_IP (served by tailscale serve on the tailnet hostname)"
        fi
      fi
    fi
  fi
fi

SKILLS_INSTALLED=0
SKILLS_SKIPPED=0
SKILLS_PLANNED=0

step 'Claude Code skills (optional, --with-skills only)'
if [ "$WITH_SKILLS" -eq 0 ]; then
  skip_msg 'Skill install is off. Run with --with-skills to install skills from skills/.'
elif [ ! -d "$REPO_DIR/skills" ]; then
  skip_msg 'No skills directory in the repo. Nothing to install.'
else
  SKILLS_TARGET="$HOME/.claude/skills"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] would run: mkdir -p %s\n' "$SKILLS_TARGET"
  else
    mkdir -p "$SKILLS_TARGET"
  fi
  for skill_dir in "$REPO_DIR/skills"/*/; do
    [ -d "$skill_dir" ] || continue
    SKILL_NAME="$(basename "$skill_dir")"
    if [ "$SKILL_NAME" = "_template" ]; then
      continue
    fi
    if [ ! -f "$skill_dir/SKILL.md" ]; then
      warn_msg "Skill $SKILL_NAME has no SKILL.md. Skipping it."
      continue
    fi
    SKILL_TARGET="$SKILLS_TARGET/$SKILL_NAME"
    if [ -f "$SKILL_TARGET/SKILL.md" ] && cmp -s "$skill_dir/SKILL.md" "$SKILL_TARGET/SKILL.md"; then
      skip_msg "Skill $SKILL_NAME is already installed and identical"
      SKILLS_SKIPPED=$((SKILLS_SKIPPED + 1))
      continue
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      printf '[dry-run] would copy: %s -> %s\n' "$skill_dir" "$SKILL_TARGET"
      SKILLS_PLANNED=$((SKILLS_PLANNED + 1))
    else
      mkdir -p "$SKILL_TARGET"
      if cp -R "$skill_dir/." "$SKILL_TARGET/" && [ -f "$SKILL_TARGET/SKILL.md" ]; then
        ok_msg "Skill $SKILL_NAME installed"
        SKILLS_INSTALLED=$((SKILLS_INSTALLED + 1))
      else
        fail_msg "Skill $SKILL_NAME copy failed."
        FAILURES=1
      fi
    fi
  done
  if [ "$SKILLS_INSTALLED" -eq 0 ] && [ "$SKILLS_SKIPPED" -eq 0 ] && [ "$SKILLS_PLANNED" -eq 0 ]; then
    say 'No skills found in skills/ besides the template. Nothing to install.'
  elif [ "$DRY_RUN" -eq 1 ]; then
    say "Skills: $SKILLS_PLANNED would be installed or updated, $SKILLS_SKIPPED already up to date."
  else
    say "Skills: $SKILLS_INSTALLED installed or updated, $SKILLS_SKIPPED already up to date."
  fi
fi

step 'Start dashboard and daemon'
start_service() {
  local name="$1"
  local entry="$2"
  local pid_file="$REPO_DIR/data/$name.pid"
  local log_file="$REPO_DIR/logs/$name.log"
  if [ -f "$pid_file" ] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    skip_msg "$name is already running (PID $(cat "$pid_file"))"
    return 0
  fi
  (cd "$REPO_DIR" && FACTORY_OPERATOR_TOKEN="$OPERATOR_TOKEN" FACTORY_WEB_PORT="$WEB_PORT" nohup node "$entry" >> "$log_file" 2>&1 & echo $! > "$pid_file")
  ok_msg "$name started (PID $(cat "$pid_file"), log: $log_file)"
}
if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] would start the dashboard (node app/web/server.ts) and daemon (node app/daemon/main.ts) in the background\n'
  printf '[dry-run] would open http://127.0.0.1:%s in the browser\n' "$WEB_PORT"
elif [ "$START_SERVICES" -eq 0 ]; then
  skip_msg 'Not starting services (--no-start).'
  MANUAL_STEPS+=("Start the dashboard and daemon: (cd $REPO_DIR && FACTORY_OPERATOR_TOKEN=\$(cat data/operator-token) npm run start:web) and (cd $REPO_DIR && npm run start:daemon)")
elif [ "$FAILURES" -ne 0 ]; then
  warn_msg 'Verification failed above, so services were not started. Fix the failures and run this script again.'
else
  start_service web app/web/server.ts
  start_service daemon app/daemon/main.ts
  SERVICES_STARTED=1
  DASHBOARD_UP=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if curl -s -o /dev/null "http://127.0.0.1:$WEB_PORT/"; then
      DASHBOARD_UP=1
      break
    fi
    sleep 0.5
  done
  if [ "$DASHBOARD_UP" -eq 1 ]; then
    ok_msg "Dashboard is up at http://127.0.0.1:$WEB_PORT"
    open "http://127.0.0.1:$WEB_PORT" || true
  else
    warn_msg "Dashboard did not answer on port $WEB_PORT yet. Check the log: $REPO_DIR/logs/web.log"
  fi
  if [ -f "$REPO_DIR/data/daemon.pid" ] && kill -0 "$(cat "$REPO_DIR/data/daemon.pid")" 2>/dev/null; then
    ok_msg 'Daemon is running'
  else
    warn_msg "Daemon is not running. Check the log: $REPO_DIR/logs/daemon.log"
  fi
fi

printf '\n'
say 'Done. Summary:'
if [ "${#MANUAL_STEPS[@]}" -eq 0 ]; then
  say 'No manual steps remain.'
else
  say 'Remaining manual steps:'
  for manual_step in "${MANUAL_STEPS[@]}"; do
    printf '  - %s\n' "$manual_step"
  done
fi
if [ "$SERVICES_STARTED" -eq 1 ]; then
  say "Dashboard: http://127.0.0.1:$WEB_PORT"
  say "Log in with the operator token: $OPERATOR_TOKEN"
  say "The token is stored in $TOKEN_FILE. Keep it private."
  say "Stop the services with: bash scripts/stop.sh"
else
  say 'Next: start the dashboard with npm run start:web and the daemon with npm run start:daemon.'
fi
say "Launchd is not installed by this script. The non-login auth branch (A/A', B, C, D) is still TBD."
say 'Before installing launchd, reboot with no one logged in and check which branch works.'
if [ "$FAILURES" -ne 0 ]; then
  fail_msg 'Some verification steps failed. See above.'
  exit 1
fi
exit 0
