# AI Factory — agent.md

> Final plan: `docs/ai-factory-plan.md` (direct implementation, revision 3; in Korean)
> This file condenses the plan into execution instructions. If it disagrees with the plan, the plan is right.
> This file stays under 200 lines. Details live in `docs/agent/`, linked below.

## What this project is

- A personal AI agent factory, implemented directly without Orca. Dashboard web + SQLite + Claude Code account.
- The owner registers a goal in the dashboard, the daemon picks a factory by its rules, the planner writes a plan, and the owner must approve it before it runs.
- The automation scope ends at work branch push and PR creation. Merging is done by the owner directly on GitHub. Deployment is out of scope.
- Stack: TypeScript, Node 24 LTS, `@anthropic-ai/claude-agent-sdk` 0.3.337 pinned, `node:sqlite`.
- Account: the owner's single Claude account, personal subscription login. This is not a product for other people (plan chapter 13).

## Current status

- M0 pre-checks: done on another Mac. The iMac is Apple M4 with 24GB memory, confirmed.
- The remaining iMac checks (disk, macOS/Node versions, non-login launchd authentication, pmset) could not be confirmed. The launchd branch is TBD — no branch (A–D) is assumed.
- M1 complete, pushed to GitHub (2026-12-10, commit e4292346de6362693b84a5b9642dfa3788e4e570).
  Daemon core, dispatch and execution loop, and integration verification with a fake SDK. Details: [docs/agent/m1.md](docs/agent/m1.md).
- M2 dashboard MVP complete, pushed to GitHub (2026-12-10, commit cf2b6fef21d8635e6f525c4d46e1d2c69540378a).
  Details: [docs/agent/m2.md](docs/agent/m2.md).
- M3 question reduction and operations complete, pushed to GitHub (2026-12-10, commit 2ee83db2719f591b28f7578ba4918e762826ed98).
  Details: [docs/agent/m3.md](docs/agent/m3.md).
- M4 expansion complete, pushed to GitHub (2026-12-10, commit 473a89d97ec34a75e17681d71ec31c0c4f8033c1).
  Details: [docs/agent/m4.md](docs/agent/m4.md).
- M5 dashboard next stage complete, pushed to GitHub (2026-12-10, commit d5831051c936328b03f6141c35c488544372d452).
  Details: [docs/agent/m5.md](docs/agent/m5.md).
- Phase A security hardening complete, pushed to GitHub (2026-12-11, commit 40bcd38a89ec403922c6acdb55b296b9ba3b19ec). SDK deny-list, known-secret redaction, verify_cmd allow-list, dashboard read auth, scrypt operator tokens, CSRF, path containment, plist escaping, permissions. Details: [docs/agent/advancement-a.md](docs/agent/advancement-a.md).
- Phase B refactoring complete, pushed to GitHub (2026-12-11, commit 521fb73946e6ad5e8b4a5ec92a9f99a9dafd5fa7). Real push + PR creation, real daemon loop, failure containment, planning-stage limit handling, retry and factory controls, typed settings registry, dead-code removal, real SDK adapter, migration 004, HTTP-level tests, module splits. Details: [docs/agent/advancement-b.md](docs/agent/advancement-b.md).
- Phase C design/UX polish complete, pushed to GitHub (2026-12-11, commit 7483f08d10559a033fc7d44f43f1b22988e85d57). Operator-token first run, example goal and seed script, approval-gate explanation, CSS tokens, dark mode, 6-column kanban that fits at 1280px, inbox affordances and empty states, loading/error/retry states, 640px nav, formatted data, accessibility pass, attention signals verified live. Login persistence fixed in the same push (`GET /api/auth/status`). Details: [docs/agent/advancement-c.md](docs/agent/advancement-c.md).
- Per-role model selection complete, pushed to GitHub (2026-12-11, commit 273ac03e8ec70c5cc297914a7bfcbbabd903bde2). The daemon picks the Claude model by role (planner/implement/review sonnet, fix/verify/retro haiku), overridable per role in settings (`model_<role>`, opus/sonnet/haiku only), recorded in `runs.model` and shown on the usage screen grouped by model. Four profiles (balanced/quality/savings/custom) chosen at install time (`--model-profile` or an interactive prompt; default balanced; custom prompts per role), applied by `scripts/seed-models.ts` without overwriting owner-set values; the settings screen shows the current profile (`matchProfile`: exact preset match, otherwise custom) and has a profile picker (preset radios apply all five keys at once; per-role selects edit one role; `model_*` rows removed from the generic table). Details: [docs/agent/models.md](docs/agent/models.md).
- Review fixes (2026-12-23): current rules for report detection, budgets, controls, gates, scope checks, and providers. Details: [docs/agent/review-fixes.md](docs/agent/review-fixes.md).
- The pilot starts with one factory. With 24GB (the 16GB+ branch), two factories and account-wide concurrency of 2 are possible, and factory 2 is enabled with the `factory2_enabled` setting.
- Live SDK runs and real PRs are done on the owner's MacBook. Still to do: iMac install with the launchd branch decision, the real daemon kill-resume test, and the regression pass on the iMac (Phase D3–D5).

## Layout (plan 3.1)

```text
app/
  shared/  db.ts, account.ts, types.ts, settings.ts,
           schema/migrations/001_init.sql … 017_init.sql
  daemon/  main.ts, core.ts, runsession.ts, stages.ts, loopops.ts, sdk.ts,
           machine.ts, dispatcher.ts, sessions.ts, tools.ts, models.ts,
           git.ts, limits.ts, cleanup.ts, redact.ts, run_messages.ts,
           archive.ts, merge.ts, questions.ts, backup.ts, launchd.ts,
           expansion.ts, ops.ts, guard.ts, factory_tools.ts, factory-mcp-stdio.ts,
           attachments.ts, prfollow.ts,
           schedules.ts, preview.ts, browser.ts, providers/
  web/     server.ts, api.ts, helpers.ts, goals.ts, plans.ts, usage.ts,
           catalog.ts, kanban.ts, ops.ts, sse.ts, auth.ts,
           timeline.ts, push.ts, schedules.ts, public/index.html, public/util.js,
           public/app.js, public/sw.js
test/      machine.test.ts, redact.test.ts, migration.test.ts, sessions.test.ts,
           tools.test.ts, limits.test.ts, git.test.ts, cleanup.test.ts,
           run_messages.test.ts, main.test.ts, loop.test.ts, dashboard.test.ts,
           archive.test.ts, merge.test.ts, questions.test.ts, ops.test.ts, resume.test.ts,
           dispatcher.test.ts, expansion.test.ts, m5.test.ts, phase-b.test.ts,
           design.test.ts, models.test.ts, home.test.ts, timeline.test.ts, push.test.ts,
           pr-followup.test.ts, attachments.test.ts,
           schedules.test.ts, preview.test.ts
docs/
  agent/   performance.md, m1.md, m2.md, m3.md, m4.md, m5.md, rules.md, advancement-a.md,
           advancement-b.md, advancement-c.md, models.md, review-fixes.md
```

The iMac install paths follow plan 3.1 (`/Users/Shared/factory/app`, `data/factory.db`, and so on). This workspace holds only the scaffold.

## Milestones (plan chapter 14)

- [x] M0 pre-checks — done on another Mac, half a day of iMac checks remaining
- [x] M1 daemon core (4 days) — completion criteria met, pushed to GitHub. Details: [docs/agent/m1.md](docs/agent/m1.md)
- [x] M2 dashboard MVP (3 days) — integrated inbox, attention signals, plan review, run transcript view, goal list/registration/detail, overview cards, minimal settings, API, SSE, operator auth. Details: [docs/agent/m2.md](docs/agent/m2.md)
- [x] M3 question reduction and operations (4 days) — decisions, assumptions, blocks, rules, batching, assumption verdicts in review, fix loop, merge detection, limit handling, restart resume, launchd, backup, cleanup, transcript archiving (gz). Pushed to GitHub. Details: [docs/agent/m3.md](docs/agent/m3.md)
- [x] M4 expansion (3 days) — full auto-dispatch rules, factory 2, knowledge injection, verify role. Pushed to GitHub. Details: [docs/agent/m4.md](docs/agent/m4.md)
- [x] M5 dashboard next stage (5–6 days) — kanban, PR cards and merge-ready badges, diff preview, partial plan edit then approve, assumption verdict overrides, batch handling, usage/limits view, activity log, ops card and buttons, templates/attachments, rules/knowledge screens, responsive layout, manual transcript cleanup. Pushed to GitHub. Details: [docs/agent/m5.md](docs/agent/m5.md)

The MVP is M0–M3, about 2.5 weeks.

## Better performance with less code

Small is fast. The full 9 items are in [docs/agent/performance.md](docs/agent/performance.md).

1. The daemon decides; the LLM only thinks
2. Two dependencies only: the Agent SDK and zod. Do not add another without a strong reason. No build, no framework
3. Narrow tools per role, small prompts
4. Never ask the same question twice
5. Store only each run's share of cost. Summing cumulative values doubles it
6. Do not trust "done". Verify with verify_cmd
7. Keep SQLite small and touch it in one place only
8. Redact transcripts before storing, and do not leave them in the hot DB for long
9. Model choice alone does not determine performance

## Working rules (summary)

The full text is in [docs/agent/rules.md](docs/agent/rules.md).

- No comments in code files (`app/` and `test/` `.ts`/`.sql`/`.js` files, `scripts/`). `//`, `/* */`, `--`, and `<!-- -->` comments are banned. `//` inside a string is not a comment, so it stays.
- No AI-authorship statement in commit messages or PR bodies. "Generated by", "Written by AI", "Co-Authored-By" an AI, and similar attributions are banned.
- Never downgrade a found defect to a known limitation. A defect found during a phase is fixed in that phase; deferral needs a written category (out of scope per plan, blocked on hardware/external condition, or explicitly owner-approved). A user-visible defect is never deferrable on its own. Full text: [docs/agent/rules.md](docs/agent/rules.md).
- No unattended continuous execution. A goal runs only after the owner presses "start" and approves the plan, and it stops when it finishes. A schedule may register and plan a goal, but a scheduled goal always waits for the owner's approval.
- `bypassPermissions` is banned. Never read secret files (`.env*`, `*.pem`, `*.key`, and so on).
- Never hand off to another account. On a limit, stop; auto-resume at most 3 times, then `waiting_human`.
- Never push directly to `main` or a deployment branch. Merging is done by a human directly on GitHub.

## Verification

```sh
npm test        # node --test — state machine, redaction, loop, and dashboard tests
npm run typecheck  # tsc --noEmit — type checking only, no build
npm run start:web  # node app/web/server.ts — dashboard (127.0.0.1:8787)
npm run start:daemon  # node app/daemon/main.ts — daemon
```

- Run `npm install` on the iMac. The SDK 0.3.337 is pinned.
- Install and onboarding are one command on a Mac: `bash scripts/install.sh` (idempotent, macOS only, `--dry-run` prints what it would do). It checks logins and prints the exact login command when one is missing; it never logs in automatically and never installs launchd. `bash scripts/install.sh --with-tailscale` also exposes the dashboard inside the tailnet via tailscale serve; the dashboard stays bound to 127.0.0.1. `bash scripts/install.sh --with-skills` installs user-defined Claude Code skills from `skills/` into `~/.claude/skills/`; details in `skills/README.md`.
- Integration verification runs a "one-line README change" goal from plan approval to PR in a practice repo. Completion is confirmed on screen and in the PR. A 200 from the API alone does not count as done (plan chapter 15).
- Phase close: before a phase is reported complete, every deferred item in its phase doc must carry a category (out of scope per plan, blocked on hardware/external condition, or explicitly owner-approved). A user-visible defect filed as a "known limitation" keeps the phase open. Full text: [docs/agent/rules.md](docs/agent/rules.md).
