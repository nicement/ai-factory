# AI Factory

![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)
![Node](https://img.shields.io/badge/Node-%3E%3D24-brightgreen.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)
![Tests](https://img.shields.io/badge/tests-338%20passing-brightgreen.svg)

## 한국어 소개

목표를 등록하면 AI 에이전트가 계획, 구현, 리뷰를 거쳐 GitHub PR까지 만드는 개인용 시스템입니다. 계획을 승인하고 PR을 merge하는 일은 사람이 합니다. 대시보드(웹), 데몬, SQLite로 이루어져 있고 TypeScript를 사용합니다.

![홈 화면: 계획 승인, 질문 답변, 막힌 작업 처리를 한곳에서 하는 모습](docs/screenshots/home.png)

![칸반 화면: 목표를 대기, 계획, 실행, 검토, 승인 대기, 종료로 나눠 보여 주는 모습](docs/screenshots/kanban.png)

화면의 내용은 `npm run seed:demo`로 넣은 예시 데이터입니다.

### AI에게 맡긴 것과 사람이 결정한 것

| 담당 | 하는 일 |
| --- | --- |
| AI 에이전트 | 계획 작성, 구현, 리뷰와 수정, 회고. 스스로 풀 수 있는 질문과 막힘 처리 |
| 데몬(정해진 규칙대로 움직이는 코드) | 상태 전이, 작업 배분, 예산과 사용 한도 처리, 계획 밖 파일 변경 검사, 검증 명령 실행, 작업 브랜치 push와 PR 생성 |
| 사람 | 목표 등록, 계획 승인과 반려, 취향·비용·되돌릴 수 없는 선택에 대한 답, 규칙과 예산 설정, PR merge |

- **실행 흐름은 AI에게 맡기지 않았습니다.** 재시작 복구, 비용 상한, 승인 게이트를 보장하기 위해 진행 순서는 데몬이 정합니다([계획서](docs/ai-factory-plan.md) 1장).
- **"다 했다"는 말만으로 넘어가지 않습니다.** 계획에 적힌 검증 명령(`verify_cmd`)과 리뷰를 통과해야 merge 준비 상태가 됩니다.
- **승인에는 예외가 있습니다.** 기본 설정에서는 일반 파일 하나만 바꾸는 작업 하나짜리 저위험 계획이 자동으로 승인됩니다. 이 자동 승인은 설정에서 끌 수 있습니다. 반대로 승인 절차 없이 실행하도록 설정할 수도 있지만, 예약으로 등록된 목표는 항상 승인을 기다립니다.
- **merge와 배포는 자동화하지 않았습니다.** merge는 사람이 GitHub에서 직접 하고, 배포는 이 시스템의 범위 밖입니다.

## 만든 이유

고정된 PC에 설정해 둔 에이전트를 이용해, 장소에 구애받지 않고 작업을 이어 가고 싶어서 만들었습니다. 직접 쓰면서 제 방식에 맞게 바꿔 가는 것도 목적이었습니다.

## 만든 방식

전체 흐름은 제가 정해 요청했고, 코드는 직접 쓰지 않고 100% AI로 구현했습니다.

## 써 보고 느낀 점

프로그래밍 언어에 국한되지 않고 원하는 바를 구현할 수 있다는 점이 인상적이었습니다.

## Overview

A personal AI agent factory that runs on the owner's single Claude account. The owner registers a goal in the dashboard, the daemon plans it, and it only runs after the owner approves it. Pushing the work branch and creating a PR are automatic; merging is done by the owner directly on GitHub.

It is a personal system built for the owner's own use, not a product for other people, and it does not deploy anything. It does not use an external orchestrator such as Orca.

## Contents

- [한국어 소개](#한국어-소개)
- [만든 이유](#만든-이유)
- [만든 방식](#만든-방식)
- [써 보고 느낀 점](#써-보고-느낀-점)
- [Overview](#overview)
- [Features](#features)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Getting started](#getting-started)
- [Installation](#installation)
- [Usage](#usage)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Status and roadmap](#status-and-roadmap)
- [Documentation](#documentation)
- [Development](#development)
- [Agent workflow skills](#agent-workflow-skills)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Approval gate**: with the default gate mode, only low-risk plans run without the owner's approval. A goal is planned, reviewed, and only then executed. The gate is enforced by a deterministic daemon, not by prompting the model to behave.
- **Master session per goal**: a master coordinates subagent sessions, pre-judges questions it can resolve itself, and escalates only real decisions (preference, cost, irreversible) to the owner. Intervention counts are visible per goal.
- **Fleet view**: every goal as a row with stage progress (plan, approval, execution, review, done), running agent, task progress, cost, gate state, and the latest master/agent message. Selecting a goal shows its flow and a feedback box without leaving the page.
- **Parallel execution**: goals run side by side, and inside a goal independent tasks run concurrently in separate worktrees (configurable cap), dependent tasks receive predecessor branches, and the daemon integrates branches before review.
- **Report goals**: investigate-only goals finish as dashboard reports with no push and no PR, enforced from the goal text itself. Goals that build a report feature stay code goals.
- **Feedback loop**: comments on runs and diff lines reach the master, which states how the next judgment changes; pausing and commenting steers the next session.
- **History-based judgment**: decisions, messages, and comments stored in SQLite are injected into plan, task, and review prompts, so agents discuss and resolve blocks among themselves. Agents can look up owner rules and past decisions of the repository, and the reviewer judges every assumption; a rejected one is fixed before merge.
- **Scope check**: the daemon compares changed files with the plan's `owned_paths` and stops when a task touched anything else. Verification commands that always pass, such as `ls`, are rejected.
- **Budgets**: each goal can have a budget. A goal that uses it up stops and asks the owner; the budget can be changed on the goal screen. Providers that report no price are counted with an estimated token price from settings.
- **Immediate stop**: pause, cancel, and factory stop end the running session within about a second, and resume continues from the same stage.
- **Rule settings**: master auto-resolution, report no-PR, fix-round cap, agent-added steps, and gate mode are owner settings, not code changes. Gate mode `observe` and `off` run plans without waiting for approval; the default is `enforce`. Global rules are edited as plain text, one per line, and injected into plan and review prompts.
- **Minimal intervention**: low-risk plans (one task, one ordinary file; never a folder, config, or migration) auto-approve, routine failures self-recover, and usage-limit waits probe and resume automatically.
- **Multiple providers**: Claude and Codex can take every role; Gemini and Antigravity can implement, fix, and verify. The CLIs can be connected from settings, which shows install and login state for each. The master session picks a provider per task from the owner's guidance text, and each run records the provider that executed it. The daemon commits changes a sandboxed worker could not commit itself.
- **Safety internals**: state-transition CAS, first-answer-wins gates, worktree removal without force, idempotent worktree creation, dependency cycle checks, stale/unverifiable agent states, lazy diff loading, and cleanup candidate scanning.
- Goal registration, plan drafting and approval, implementation, review, and retrospectives.
- Work branch pushes and PR creation; merging stays with the owner on GitHub.
- Per-run cost and token records, with account, factory, and session tracked — including cost by model.
- Per-role Claude model selection: four profiles (balanced / quality / savings / custom), chosen at install time or changed later from the dashboard settings screen.
- Transcript redaction, gz archiving, and backups.
- A dashboard with goal management, kanban, plan review, inbox, run transcripts, usage and limits, and operations.
- Security: operator login, security headers, secret redaction, and a deny-list on secret files (see [docs/agent/advancement-a.md](docs/agent/advancement-a.md)).

## How it works

1. The owner registers a goal in the dashboard: title, body, target repo, priority, and budget. The repo picker can also create a brand-new GitHub repo (private by default, cloned into `data/repos/`) or clone an existing `owner/name` repo; each repo keeps its own local checkout for worktrees.
2. The daemon picks one factory by its rules. The pilot starts with one factory, and a second factory can be enabled in settings.
3. The planner writes a plan. A plan contains the task list, ownership scope, and a verification command (`verify_cmd`).
4. The owner reviews the plan in the dashboard and approves it before anything runs. Without approval, nothing runs.
5. Once implementation finishes, it goes through review, and only passes `verify_cmd` does it become ready_to_merge.
6. The daemon pushes the work branch (`factory/<factory>/g<goal>-<name>`) and creates a PR.
7. After review passes, the daemon watches the PR on GitHub. When a check fails or the PR conflicts with the default branch, it hands the failure log or the started merge to a fix session, pushes the result to the same PR, and reviews it again. It asks for the merge once the checks pass. Merging is done by the owner directly on GitHub.

When something blocks or a question comes up, the daemon does not stop; it records it. Blocked items are batched every 10 minutes and handled together, and the decision cache and assumption records keep the same question from being asked twice.

### What it does, and what it does not do

It does:

- Goal registration, plan drafting and approval, implementation, review, and retrospectives
- Work branch pushes and PR creation
- Per-run cost and token records, with account, factory, and session tracked
- Transcript redaction, gz archiving, and backups

It does not do:

- Merging (the owner does it directly on GitHub)
- Deploying
- Unattended continuous execution (a goal starts when the owner starts it and stops when it finishes; a schedule only prepares a plan and waits for approval)
- Slack, email, or other messenger integrations. Besides the dashboard badge, the count in the tab title, and the favicon dot, the only outside notification is web push to devices the owner turns on

## Quick start

Requirements:

- Node 24 LTS or later
- The owner's own Claude account, logged in with a personal subscription
- Recommended iMac specs: Apple M4, 24GB memory. With 16GB or more, two factories and up to two account-wide concurrent runs are possible
- `git` and `gh` (used for work branch pushes and PR creation)

```sh
bash scripts/install.sh
```

The installer checks tools and logins, verifies the test suite, generates
the operator token (stored in `data/operator-token`, mode 600), starts the
dashboard and daemon in the background, and opens the dashboard at
http://127.0.0.1:8787. Log in with the token it prints. Use `--no-start` to
install and verify only.

## Getting started

1. Run `bash scripts/install.sh` and log in to the dashboard with the
   operator token it prints.
2. The dashboard and daemon are already running. To restart them manually:
   `npm run start:web` and `npm run start:daemon`.
3. Register the example goal ("README 한 줄 수정", "add one line to README.md") from the templates screen, or fill it in with the example button on the goals screen, then approve its plan when it appears in the inbox.

## Installation

One command, on a Mac:

```sh
bash scripts/install.sh
```

The script is idempotent: anything already installed is skipped, anything missing is installed. It checks and installs, in order: Homebrew, Node 24 or later, `git`, `gh`, and the Claude Code CLI (via the official native installer — the npm package `@anthropic-ai/claude-code` is deprecated by Anthropic, so the script does not use it). It then checks out the repo to `/Users/Shared/factory/app` (or reuses it when run inside the repo), runs `npm ci` when `node_modules` is absent, creates the `data/`, `data/transcripts/`, `backups/`, and `logs/` directories, and verifies with `npm test` and `npm run typecheck`.

Logins are checked, never fixed automatically. If `gh` or Claude Code is not logged in, the script prints the exact command to run (`gh auth login`, `claude auth login`) and lists it as a remaining manual step at the end. It never prints or stores tokens.

Useful options:

```sh
bash scripts/install.sh --dry-run   # print what would be done, install nothing
bash scripts/install.sh --help      # print usage
```

### Updating

Install once; after that, update in place with one command:

```sh
bash scripts/update.sh
```

The updater pulls the latest code (fast-forward only), reinstalls
dependencies only when the lockfile changed, and verifies with `npm test`
and `npm run typecheck`. Only then does it back up the database to
`backups/` with VACUUM INTO, rehearse the migrations on that copy, and
apply them. If any of these steps fails, it rolls the checkout back and
leaves the database and the running services untouched. On success it swaps the
dashboard blue-green on the same port (no downtime) and restarts the
daemon after draining its current loop; interrupted goals resume on
start. `--dry-run` shows the incoming commits and changes nothing.
`bash scripts/refresh.sh` is the same flow, with `--no-pull` for a
restart-only refresh.

Start and stop the services any time with:

```sh
bash scripts/start.sh   # dashboard + daemon in the background
bash scripts/stop.sh    # stop both
```

### Tailscale access (optional)

The dashboard binds to 127.0.0.1 only and is never exposed to the public internet. To reach it from outside the device, expose it inside the tailnet with Tailscale:

```sh
bash scripts/install.sh --with-tailscale
```

With this option the script installs Tailscale when missing, connects it, and runs `tailscale serve --bg http://127.0.0.1:8787` (or the port in `FACTORY_WEB_PORT`). Anything already done is skipped, and running it again does nothing twice. Without the option, the script behaves exactly as before and Tailscale is untouched.

`tailscale serve` makes the dashboard readable to everyone on the tailnet, so restrict it with a Tailscale ACL that allows only the owner's devices to reach the factory device (for example, allow the owner's user tag on the dashboard port and deny the rest). Every dashboard page and API call requires an operator login, but the ACL is the layer that keeps the login prompt itself off other tailnet devices.

First-time login still needs a person. When Tailscale is not connected yet, the script logs in with `TAILSCALE_AUTHKEY` when that environment variable is set:

```sh
TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/install.sh --with-tailscale
```

Create the auth key in the Tailscale admin console. The script never prints or stores the key. When `TAILSCALE_AUTHKEY` is not set, the script prints the exact `tailscale up` command to run and lists it as a remaining manual step instead of blocking the rest of the install.

Manual steps that remain outside the script: approving the device in the Tailscale admin console when approval is required, and installing Tailscale on the other devices (phone, laptop) that will open the dashboard.

### Claude Code skills (optional)

Claude Code skills are user-configurable. Add your own in `skills/<name>/SKILL.md` — start from `skills/_template/SKILL.md` and see `skills/README.md` — then install them with:

```sh
bash scripts/install.sh --with-skills
```

The installer copies each `skills/<name>/` directory except `_template` into `~/.claude/skills/<name>/`. A skill only shapes how a role does its work; it never pushes, creates PRs, asks the owner questions, or changes the dashboard binding (127.0.0.1 only).

The script does not install launchd. The non-login auth branch (A/A', B, C, D) is still TBD: before installing launchd, reboot with no one logged in and check which branch works.

Manual install, as a fallback:

```sh
git clone https://github.com/nicement/ai-factory.git
cd ai-factory
npm install
```

Run `npm install` on the iMac. The runtime dependencies are `@anthropic-ai/claude-agent-sdk` 0.3.337 and `zod` 4, which defines the factory tool input schemas. There is no build step; TypeScript is used for type checking only.

The database is created automatically on first run. Migrations live in `app/shared/schema/migrations/` and apply in order (001–017). If the schema version does not match, the daemon and dashboard refuse to start.

The iMac install paths follow the plan (`/Users/Shared/factory/app`, `data/factory.db`, and so on).

## Usage

The dashboard and the daemon run separately.

```sh
npm run start:web     # Dashboard: http://127.0.0.1:8787
npm run start:daemon  # Daemon
```

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `FACTORY_DB_PATH` | `data/factory.db` | SQLite file location |
| `FACTORY_WEB_PORT` | `8787` | Dashboard port |
| `FACTORY_CHROME_PATH` | (found automatically) | Chrome used to take result screens |
| `FACTORY_OPERATOR_TOKEN` | (required) | Operator token for dashboard login. The installer generates one into `data/operator-token`; export this variable to override it. |

The dashboard binds to 127.0.0.1 only. To open it from outside the device, use `bash scripts/install.sh --with-tailscale` (see Installation).

### Dashboard

- **Home**: what needs you comes first. Approve a plan, answer a question, or open a PR on the card itself, hand over new work below it, then see running goals with their stage and latest message.
- **Handing over work**: write what you want in one box. The title comes from the first sentence and the repo defaults to the one used last. Budget, priority, and report-only are under "더 정하기". "GitHub 이슈" fills the box from an open issue; read issues written by other people before handing them over.
- **Photos and files**: attach up to five at a time when handing over work or in a goal's conversation; pasting a screenshot works too. Large photos are shrunk in the browser, and a file can be up to 5MB. Every session of that goal gets the files and may only read them. Gemini and Antigravity receive the paths but may not open images.
- **Result screens**: when a goal changes the screen and passes review, the factory computer opens the pages before and after the change in headless Chrome, at phone and desktop size, and shows them on the goal and the merge card. A repo with `index.html` at its root works as is. For others set a run command (`{port}` becomes a free port, for example `npm run dev -- --port {port}`) and up to five paths under 설정 → 결과 화면. The command runs on the factory computer outside the agent sandbox, like the verify command, with factory tokens removed. Images stay in `data/previews/`. Failing to take a screen never blocks the merge.
- **Schedules**: under "더 정하기" pick 매일, 평일마다, 매주, or 매달. At that time the goal is registered and planned, then waits for your approval even when automatic approval is on. A run is skipped while the previous goal is unfinished, and missed runs are caught up once.
- **Morning summary**: once a day, devices with notifications on get the number of finished, failed, and waiting items and the cost of the last day. The default is 08:30; change or turn it off next to the notification switch. Nothing is sent when there is nothing to report.
- **Share to hand over**: on Android, add the dashboard to the home screen and pick AI factory in the share menu to pass text, links, and photos. On an iPhone, make the shortcut described under 더보기 (text and links only). Shared content only fills the box; read it before handing it over.
- **PR status**: a goal shows the result of each GitHub check and how many automatic fixes were made. Fixes stop at the review fix cap (`rule_max_fix_rounds`) and then ask you. Turn them off with `rule_pr_followup`.
- **Phone**: below 720px the menu moves to the bottom, tables become lists, and the kanban shows one stage at a time. Add the dashboard to the home screen to open it like an app (over Tailscale, see Installation).
- **Goal conversation**: a goal opens on one conversation: plans, results, your messages, and what the running agent is reading, changing, and running, updated every 2 seconds. Approvals and questions for that goal sit above it. A message is answered when the goal's current step ends, without waiting for other goals.
- **Find and go**: `⌘K` or `Ctrl+K` (the magnifier on a phone) finds a goal or screen. Outside a text box, `N` hands over work, `I` opens the inbox, `G` goals, `H` home. `⌘Enter` sends.
- **Notifications**: turn them on per device under 더보기 or 설정. You are notified when a plan needs approval, a question needs an answer, a PR can be merged, work stays blocked, or a report is ready. Questions the master can settle first are held for up to 10 minutes. HTTPS is required, so open the dashboard through Tailscale; on an iPhone, add it to the home screen first and open it from there. The text is encrypted for your device, but delivery goes through the browser's push service (Apple, Google, Mozilla, or Microsoft).
- **Goal registration**: registering a goal moves it from draft to queued. Leave the factory blank and the daemon picks one by its rules; it can also be set manually.
- **Plan review**: read the plan summary, task tree, `verify_cmd`, and validation results, then approve or reject it. Approving creates tasks and decisions and starts the goal. A plan can also be partially edited and then approved.
- **Kanban**: view goals split into status columns. The ready_to_merge column shows a merge-ready badge.
- **Inbox**: every open approval, question, and block, oldest first. Items can be selected with checkboxes and handled in a batch. A note written when rejecting a plan is passed to the next planning session.
- **Run transcripts**: read redacted messages. Transcripts of finished runs are archived as gz files and can still be read from the dashboard.
- **Usage and limits**: daily, per-factory, per-role, and per-model usage, account limit status, limit history, and factory budgets.
- **Operations**: see the Node version, DB size, transcript size and quota, and backup list, and run archiving, backup, and transcript cleanup.
- **Templates and attachments**: create goal templates and register goals from them.
- **Rules and knowledge**: create rules and turn them on or off. Only approved knowledge is injected into prompts.

### Settings

Things changed in dashboard settings:

- `factory2_enabled`: turn on factory 2. It defaults to off, and the pilot runs with one factory.
- Model per role (`model_planner`, `model_implement`, `model_fix`, `model_review`, `model_verify`): planner, implement, and review run sonnet; fix, verify, and retrospectives run haiku. Allowed values are `opus`, `sonnet`, `haiku`. The usage screen shows cost by model, so the saving is visible. Pick a profile at install time (`bash scripts/install.sh --model-profile=quality`, `savings`, or `custom` to choose per role; default is `balanced`) or change roles later in settings. Details: `docs/agent/models.md`.
- Per-factory concurrency and daily budgets
- Transcript size cap (`transcript_quota_gb`, default 20GB). It warns at 80% and refuses to start new runs at 95%. Nothing is deleted automatically.

### Data and secrets

- Every record keeps the Claude account, factory, and session. Human actions also record who did them.
- Session transcripts are redacted before storage. Secret values and secret files such as `.env*`, `*.pem`, and `*.key` are never read.
- Finished runs are compressed to `data/transcripts/YYYY/MM/run-<id>.jsonl.gz`.
- Notification signing keys and registered device addresses are stored in the database, so backups contain them too. The private key is never returned by the API.
- Backups are made daily with VACUUM INTO and kept for 14 days. `~/.claude` and `/private/tmp/claude-*` are excluded from backups.
- Under branch B (credentials-file authentication), that file is also excluded from backups and blocked from session reads.

## Tech stack

| Area | Technology |
| --- | --- |
| Language | TypeScript 5.9 (type checking only, no build step) |
| Runtime | Node 24 LTS or later |
| Agent SDK | `@anthropic-ai/claude-agent-sdk` 0.3.337 |
| Tool input schemas | `zod` 4 |
| Database | SQLite via Node's built-in `node:sqlite`, migrations 001–017 |
| Version control | `git` and `gh` (work branch pushes and PR creation) |
| Platform | macOS (Apple M4 iMac, 24GB memory recommended) |

## Project structure

```text
app/
  shared/  db.ts, account.ts, types.ts, settings.ts,
           schema/migrations/001_init.sql … 017_init.sql
  daemon/  main.ts, core.ts, runsession.ts, stages.ts, loopops.ts, sdk.ts,
           machine.ts, dispatcher.ts, sessions.ts, tools.ts,
           git.ts, limits.ts, cleanup.ts, redact.ts, run_messages.ts,
           archive.ts, merge.ts, questions.ts, backup.ts, launchd.ts,
           expansion.ts, ops.ts, guard.ts, factory_tools.ts,
           factory-mcp-stdio.ts, providers/
  web/     server.ts, api.ts, helpers.ts, goals.ts, plans.ts, usage.ts,
           catalog.ts, kanban.ts, ops.ts, sse.ts, auth.ts,
           timeline.ts, push.ts, schedules.ts, public/index.html, public/util.js,
           public/app.js, public/sw.js
test/      machine, redact, migration, sessions, tools, limits, git, cleanup,
           run_messages, main, loop, dashboard, archive, merge, questions,
           ops, resume, dispatcher, expansion, m5, phase-b tests
docs/
  agent/   performance.md, m1.md, m2.md, m3.md, m4.md, m5.md, rules.md,
           models.md, advancement-a.md, advancement-b.md, advancement-c.md,
           review-fixes.md
  ai-factory-plan.md
```

## Status and roadmap

- M0–M5 code is complete and 338 tests pass. Live runs on the owner's MacBook completed goals end to end, including parallel agents and real PRs.
- Security hardening (Phase A), refactoring (Phase B), and design/UX (Phase C) are complete — see docs/agent/advancement-a.md, advancement-b.md, and advancement-c.md. Schema migrations run 001–017.
- Per-role Claude model selection is in: the daemon picks the model by role, with four profiles (balanced/quality/savings/custom) chosen at install time or changed later from the dashboard settings screen.
- Not done yet: daemon kill-resume verification and the iMac always-on install.
- The remaining iMac checks (disk, macOS/Node versions, non-login launchd authentication, pmset) could not be confirmed. The launchd branch (A–D) is TBD and no branch is assumed. Installation happens once the branch is decided.

## Documentation

- Final plan: [docs/ai-factory-plan.md](docs/ai-factory-plan.md) (in Korean) — the settled decisions, design principles, schema, state machine, session behavior, limits and costs, permissions and isolation, dashboard, transcript storage, milestones, operations, risks, and checks
- Execution guide: [agent.md](agent.md) — the plan condensed into execution instructions. If it disagrees with the plan, the plan is right
- "Better performance with less code": [docs/agent/performance.md](docs/agent/performance.md)

## Development

```sh
npm test        # node --test — state machine, redaction, loop, and dashboard tests
npm run typecheck  # tsc --noEmit — type checking only, no build
```

- Do not leave comments in code files. The detailed execution guide is [agent.md](agent.md), and per-topic details live in [docs/agent/](docs/agent/).
- Do not put any statement that AI wrote it in commit messages or PR bodies.
- Do not push directly to `main` or a deployment branch.

## Agent workflow skills

The approval, decision-memory, report-only, and verification rules behind
this project are also packaged as standalone skills for other agent setups:

- [Approval Gate](https://www.agensi.io/skills/approval-gate-stop-ai-agents-before-destructive-commands) — nothing runs without owner approval
- [Never Ask Twice](https://www.agensi.io/skills/never-ask-twice-decision-cache-for-ai-agents) — record decisions once, stop re-asking
- [Report, Don't Fix](https://www.agensi.io/skills/report-don-t-fix-read-only-investigation-report) — investigations end in a report, not a PR
- [Prove It's Done](https://www.agensi.io/skills/prove-it-s-done-verify-ai-agent-work-before-you-merge) — completion claims need evidence
- [Redact Secrets](https://www.agensi.io/skills/redact-secrets-mask-api-keys-tokens-before-sharing-logs) — free; keep secrets out of agent output
- [Docker Compose Doctor](https://www.agensi.io/skills/docker-compose-doctor) — free; diagnose why a Compose stack won't start
- [PR Risk Reviewer](https://www.agensi.io/skills/pr-risk-reviewer-database-api-auth-safety) — database, API, and auth risks in a pull request
- [MCP Server Audit](https://www.agensi.io/skills/mcp-server-audit-for-claude-code-codex) — audit MCP server permissions and secrets for Claude Code & Codex

The four paid workflow skills are also available together as the
[AI Agent Safety Pack](https://www.agensi.io/bundles/ai-agent-safety-pack).
All skills: https://www.agensi.io/creators/nicement

## Contributing

This is a personal project with no contribution process set up. The development rules above apply to any change.

## Acknowledgements

State separation, first-answer-wins gates, and worktree safety ideas were
informed by [Orca](https://github.com/stablyai/orca) (MIT License,
Copyright (c) Stably AI). No Orca code is copied; the implementation here
is original.

## License

MIT — see [LICENSE](LICENSE).
