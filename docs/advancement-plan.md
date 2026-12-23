# ai-factory Advancement Plan

## Vision

ai-factory works today as a private, single-operator system: a deterministic daemon plans each goal, the owner approves it, the agent runs it, and the dashboard shows the whole story. The next step is to make the same system trustworthy enough to demo to anyone and solid enough to run unattended: close the security gaps that let an agent session or a dashboard reader reach secrets, remove the correctness and reliability defects the audits found, and polish the dashboard until a first-time visitor understands it in one minute. Nothing in this plan changes what ai-factory is — a personal factory on one Claude account, one daemon, one dashboard, no deployment, no merge automation, no external notifications.

## Findings summary

Counts are findings from the three audits (security, code quality, design/UX). Severity is the auditor's rating; the plan phases below re-order by dependency, not by count.

| Area | Critical | High | Medium | Low | Total |
| --- | --- | --- | --- | --- | --- |
| Security | 1 | 4 | 5 | 3 | 13 |
| Code quality / refactoring | 4 | 6 | 8 | 3 | 21 |
| Design / UX | 0 | 3 | 7 | 5 | 15 |
| **Total** | **5** | **13** | **20** | **11** | **49** |

Top findings, in one line each:

1. **Critical (security):** `DENIED_READ_PATTERNS` in `app/daemon/redact.ts` is never enforced — SDK sessions can read `~/.claude/.credentials.json` and run `printenv`.
2. **Critical (code):** `buildPrPayload` in `app/daemon/main.ts` records a PR artifact without ever pushing the branch or creating the PR.
3. **Critical (code):** `startDaemon` runs the loop once and exits; repetition depends entirely on launchd `KeepAlive` restarts.
4. **Critical (code):** `runSession` has no `try/catch` around live SDK calls; one failure orphans a run and aborts the whole loop iteration.
5. **High (security):** all dashboard reads and the SSE stream are unauthenticated; `tailscale serve` exposes them to the whole tailnet.
6. **High (security):** `verify_cmd` is agent-authored text executed via `sh -c` as the daemon user, with no allow-list, timeout, or scrubbed environment.
7. **High (code):** `retry` and factory controls are accepted by the API and marked applied, but never executed.
8. **High (design):** the kanban board is 10 columns wide (~1,908px minimum) inside a 980px container; at 1280px most columns are off-screen with no scroll cue.
9. **High (design):** the plan-review screen never explains what Approve/Reject do, and Approve has no confirmation step.
10. **High (design):** a new user is never told about `FACTORY_OPERATOR_TOKEN`; the first write action is a dead end.

## Phase A — Security hardening (must-do before any public demo)

Do these first. A1–A3 interact: fix them together, in one pass, with one test run.

### A1. Enforce the SDK tool deny-list
- Files: `app/daemon/redact.ts`, `app/daemon/main.ts`, `app/daemon/sessions.ts`, `test/loop.test.ts`.
- Work: pass an explicit allow-list/deny-list to the Agent SDK `query()` options (allowed tools plus a `canUseTool` hook) that rejects the patterns in `DENIED_READ_PATTERNS` and any absolute path outside the worktree. Add a test asserting a denied `Read`/`Bash` call is rejected before execution.
- Acceptance: `node --test` passes, including a new test where a fake SDK session attempting `Read(~/.claude/.credentials.json)` is denied; `grep DENIED_READ_PATTERNS app/daemon` shows a caller outside `redact.ts`.
- Depends on: D1 (live SDK check) to confirm the SDK honours the options at runtime.

### A2. Wire known-secret redaction into production
- Files: `app/daemon/redact.ts`, `app/daemon/main.ts`, `app/daemon/run_messages.ts`, `test/redact.test.ts`.
- Work: call `collectKnownSecrets(process.env)` once at daemon start and pass the result through `runSession()` into every `storeRunMessage()` and `mergeToolResultFile()` call, so env secrets are redacted in stored messages, archives, and the transcript API. Feed the launchd branch-C OAuth token value into the same set when branch C is used.
- Acceptance: a regression test plants a fake env value (e.g. `FACTORY_TEST_TOKEN=planted-…`) and asserts it is redacted in a stored message; `grep collectKnownSecrets app/` shows a production caller.
- Depends on: none.

### A3. Confine `verify_cmd` to an allow-list
- Files: `app/daemon/main.ts`, `app/daemon/tools.ts`, `test/main.test.ts`.
- Work: replace `sh -c` in `defaultVerify` with argv-parsed execution of an allow-list only (for example `npm test`, `npm run typecheck`, `node --test`, plus a small set of read-only commands), with a timeout and a scrubbed environment (no `CLAUDE_CODE_OAUTH_TOKEN*`, no `GH_TOKEN`). Log the exact command and exit code. Reject any `verify_cmd` outside the allow-list at plan validation time in `tools.ts`.
- Acceptance: a test with `verify_cmd: "curl https://example.com | sh"` is rejected at validation; a test with `verify_cmd: "npm test"` runs and its exit code is recorded; `grep "sh" app/daemon/main.ts` shows no `'-c'` execution of plan text.
- Depends on: none.

### A4. Require authentication for dashboard reads and the SSE stream
- Files: `app/web/server.ts`, `app/web/sse.ts`, `test/dashboard.test.ts`.
- Work: require the operator cookie on all `GET /api/*` and `GET /api/stream` (same `operatorFromRequest()` check as writes), or add a `FACTORY_READ_AUTH` setting that defaults to on. Add security headers (`X-Frame-Options`, `Content-Security-Policy`) to web responses. Document in `README.md` that `tailscale serve` makes the dashboard readable to the tailnet and recommend Tailscale ACLs restricting it to the owner.
- Acceptance: `curl` without the operator cookie to `/api/overview` and `/api/stream` returns 401; with the cookie returns 200; README contains the Tailscale ACL note.
- Depends on: none. Blocks: any public demo.

### A5. Enforce operator roles and make operator creation work
- Files: `app/web/auth.ts`, `app/web/api.ts`, `app/web/server.ts`, `test/dashboard.test.ts`.
- Work: add a role check in `checkWriteAuth()` (or a `requireOwner()` wrapper) so `viewer` operators cannot mutate: settings, operators, transcript purge, backup. Add an owner-only `POST /api/operators/:id/token` endpoint that sets a random token via `setOperatorToken()` and returns it once, so dashboard-created operators can actually log in.
- Acceptance: a test logs in as a `viewer` and gets 403 on `PATCH /api/settings`; a test creates an operator, sets its token via the new endpoint, and logs in with it.
- Depends on: A6 (token hashing) for the new endpoint's storage.

### A6. Harden the operator token lifecycle
- Files: `app/web/auth.ts`, `app/web/server.ts`, `app/shared/schema/migrations/003_init.sql` (new).
- Work: store new tokens with a salted slow hash (scrypt with a per-operator salt) instead of plain SHA-256; add `Max-Age` (30 days) to the operator cookie; add a token-rotation endpoint; compare tokens with `timingSafeEqual`; add an in-memory login-attempt limiter (5 failures per 15 minutes per login + IP); validate `FACTORY_OPERATOR_TOKEN` length at bootstrap (reject tokens shorter than 32 characters).
- Acceptance: tests assert a short env token is rejected at startup, a rotated token invalidates the old one, and 6 rapid failed logins are throttled; `grep sha256 app/web/auth.ts` shows no unsalted hash for new tokens.
- Depends on: 003 migration for the salt column. Blocks: A5 (new endpoint stores via the new hash).

### A7. Fix CSRF coverage for DELETE and logout
- Files: `app/web/public/index.html`, `app/web/server.ts`.
- Work: attach the `x-csrf-token` header for `DELETE` requests in the frontend `api()` helper (attachment delete and template delete currently always get 403). Require a valid CSRF pair on `POST /api/auth/logout` as well.
- Acceptance: attachment delete and template delete succeed from the dashboard with a logged-in operator (manual check or HTTP test); logout without a CSRF token is rejected.
- Depends on: none.

### A8. Apply backup exclusions and wire or delete the transcript-backup plan
- Files: `app/daemon/backup.ts`, `test/ops.test.ts`.
- Work: build `--exclude` flags from `BACKUP_EXCLUSIONS` into the rsync argv (and add `/private/tmp/claude-*`); either wire the plan into a real caller or delete the plan builder. Fix the `claude-tmp` entry to match the real `/private/tmp/claude-<uid>` location.
- Acceptance: a test asserts the rsync argv contains `--exclude` for `.claude/.credentials.json` and `/private/tmp/claude-*`; no dead plan builder remains unless it has a caller.
- Depends on: none.

### A9. Contain transcript, attachment, and backup paths
- Files: `app/daemon/archive.ts`, `app/daemon/ops.ts`, `app/web/api.ts`.
- Work: after joining a DB-supplied `transcript_path` or attachment name to its base directory, assert `path.resolve(abs)` starts with the resolved base directory (plus separator) in `readArchivedRun()`, `purgeTranscripts()`, `getAttachment()`, and `deleteAttachment()`; re-run `safeAttachmentName()` on the DB value before use.
- Acceptance: a test with `transcript_path: "../../etc/passwd"` in the DB is rejected and no file outside the transcripts directory is read or deleted.
- Depends on: none.

### A10. Escape XML in launchd plist generation and wire the branch-C token file
- Files: `app/daemon/launchd.ts`, `test/ops.test.ts`.
- Work: add an `escapeXml` helper and apply it to every interpolated value in `plistXml()`; have the daemon (or the install flow) actually call `loadOAuthTokenFile()` when branch C is selected, feed the token value to `collectKnownSecrets()` (see A2), and document who writes the token file and with what mode. Note: launchd branch selection is still TBD; this item is latent until then.
- Acceptance: a test with `label: "a & b <c>"` produces a plist containing `&amp;` and `&lt;`; `grep loadOAuthTokenFile app/` shows a production caller.
- Depends on: A2.

### A11. Extend secret-pattern coverage and harden file permissions
- Files: `app/daemon/redact.ts`, `app/shared/db.ts`, `app/daemon/archive.ts`, `app/daemon/backup.ts`, `scripts/install.sh`, `test/redact.test.ts`.
- Work: add missing token families to `redact.ts` (at least `sk-proj-`, `sk_live_`, `npm_`, 40-hex GitHub classic tokens) and a generic JSON `"key": "value"` rule for known secret names; lower or remove the 5-line env-dump threshold. Set `0600` on the DB file after `openDatabase()`, `0700` on `data/`, `data/transcripts/`, `backups/` (in both code and `install.sh`), and write archive files with `{mode: 0o440}` atomically instead of chmod-after-write.
- Acceptance: `node --test` passes with new redaction cases; a fresh `openDatabase()` file has mode `0600` (`stat` check); a fresh archive file is never world-readable between write and chmod.
- Depends on: none.

### A12. Stop leaking error details and harden small web paths
- Files: `app/web/server.ts`, `app/web/auth.ts`, `app/daemon/main.ts`, `app/daemon/git.ts`.
- Work: return a generic `internal error` for 500 responses and log the detail server-side; wrap `decodeURIComponent` in `parseCookies()` in try/catch; reject branches starting with `-` in `checkMergeReadyGoals()` (or use `gh pr view -- …`).
- Acceptance: a request that triggers a 500 returns no filesystem or SQLite path in the body; a malformed `%` cookie does not crash the request; a branch named `-x` is rejected before `gh` runs.
- Depends on: none.

### A13. Implement the auth-status display (promised, not built)
- Files: `app/web/api.ts`, `app/web/public/index.html`, `docs/agent/m2.md`.
- Work: compute days-until-expiry for `credential_expires_at` in the accounts/overview views, highlight under 7 days (and expired) in red; add the same warning for the operator token once token expiry exists (A6). This is the follow-up promised when the login decision was made.
- Acceptance: a seeded account with `credential_expires_at` 3 days out shows a red warning on the overview screen (screenshot or DOM check); `docs/agent/m2.md` no longer lists auth-status display as pending.
- Depends on: A6 (for the operator-token half).

## Phase B — Refactoring (pay down debt that blocks A and C)

Do B1–B4 before Phase D; the rest can run in parallel with Phase C.

### B1. Execute the push and PR creation (correctness defect)
- Files: `app/daemon/main.ts`, `app/daemon/git.ts`, `test/loop.test.ts`.
- Work: inside `buildPrPayload` (or a new `pushAndOpenPr` in `main.ts`, using the injected `deps.executeGit`), run `git push origin <branch>` then `gh pr create …`; only after both succeed insert the `pr` artifact and the `push`/`pr` events. A failed push leaves no `pr` artifact and moves the goal to `waiting_human`, not `reviewing`.
- Acceptance: a loop test with a fake `executeGit` asserts both commands ran and the `pr` artifact exists only after success; a failed-push test asserts no `pr` artifact and goal status `waiting_human`.
- Depends on: none. Blocks: D2 (real PR).

### B2. Make the daemon a real loop with back-off and graceful shutdown
- Files: `app/daemon/main.ts`, `app/daemon/launchd.ts`, `test/main.test.ts`.
- Work: add an explicit loop in `startDaemon` (`while (!shutdown) { await runLoop(…); await sleep(pollMs) }`, `pollMs` from settings/env, default 30–60s), handle `SIGINT`/`SIGTERM` for graceful shutdown (the web server already does this), and keep launchd `KeepAlive` only as a crash supervisor. Honour `probeDelayMs` from `limits.ts` instead of restarting immediately.
- Acceptance: a test with a fake `LoopDeps` shows `startDaemon` runs the loop more than once; `grep setInterval app/daemon/main.ts` shows the loop timer; SIGTERM exits cleanly.
- Depends on: none. Blocks: D4 (daemon-kill test).

### B3. Contain failures: per-goal guards, SDK error propagation, transaction wrapper
- Files: `app/daemon/main.ts`, `app/daemon/sessions.ts`, `app/shared/db.ts`, `test/loop.test.ts`, `test/main.test.ts`.
- Work: wrap the SDK section of `runSession` in `try/catch` — on throw, `finishRun`, mark the run hot, insert an `events(kind='error')` row, and return a typed failure; check `outcome.error` and `result.is_error` and treat them as task failure (escalate), not success. Wrap each goal iteration in `runLoop` in `try/catch` that logs the goal id + error as an event and continues. Add a `withTransaction(db, fn)` helper in `db.ts` (same `BEGIN/COMMIT/ROLLBACK` pattern as `applyMigration`) and wrap `approvePlan`, `rejectPlan`, per-task state changes in `runTaskStage`, `buildPrPayload` artifact inserts, and multi-statement API writers (`patchPlan`, `batchInbox` per item, `createGoal` + `setGoalStatus`).
- Acceptance: a loop test with a fake SDK handle whose iterator throws finishes the run as failed, records an error event, and still processes the next goal; a test injecting a failure mid-`approvePlan` leaves no partial rows.
- Depends on: none.

### B4. Fix planning-stage limit handling
- Files: `app/daemon/machine.ts`, `app/daemon/main.ts`, `test/loop.test.ts`.
- Work: extend `machine.ts` so `limit` is valid from `planning` (and `plan_review`); use `'limit'` (not `'pause'`) in the planning branch; replace the bare `pause` on missing/invalid plan with a distinct `escalate` + `events(kind='error')` so the cause is visible in the inbox.
- Acceptance: a loop test where the fake SDK emits a limit signal during planning ends with the goal `limited`, and a probe recovers it.
- Depends on: none.

### B5. Implement or remove the unimplemented controls
- Files: `app/daemon/main.ts`, `app/web/api.ts`, `app/shared/schema/migrations/001_init.sql`, `002_init.sql`, `test/main.test.ts`.
- Work: implement `retry` in `applyPendingControls` (reset the goal's failed tasks to `todo`, reset `attempts`, resume to the recorded state), or remove `'retry'` from the API allow-list and the CHECK until it exists. Implement `applyPendingFactoryControls` consumed by `runLoop` (factory pause skips dispatch for that factory; `stop` cancels its active goals), or remove `factoryControl` until it is wired.
- Acceptance: a test asserts a `retry` control changes task state; a test asserts a factory pause control changes dispatch. No control is marked applied without being executed.
- Depends on: none.

### B6. Guard JSON parsing and fix `getSchemaVersion`
- Files: `app/daemon/main.ts`, `app/daemon/archive.ts`, `app/daemon/tools.ts` (or `app/shared/db.ts`), `app/shared/db.ts`.
- Work: add a shared `parseJson<T>(text, fallback)` helper returning `{ok, value, error}`; use it for `plans.body`, `tasks.contract`, and archive reads, inserting an `events(kind='error')` row and escalating/pausing the goal on failure instead of throwing. Make `getSchemaVersion` distinguish "table missing" (return 0) from other errors (rethrow).
- Acceptance: tests with a malformed `plans.body` and a malformed `tasks.contract` pause/escalate the goal instead of crashing the loop; a corrupt DB file raises instead of being treated as fresh.
- Depends on: B3 (error-event plumbing).

### B7. Centralise settings with a typed registry
- Files: `app/shared/settings.ts` (new), `app/daemon/archive.ts`, `app/daemon/expansion.ts`, `app/daemon/questions.ts`, `app/web/api.ts`, `test/m5.test.ts`.
- Work: move `getSetting`/`getSettingNumber` to `app/shared/settings.ts` with a typed registry (`{key, type: 'boolean' | 'number', default, min?, max?}`) covering `transcript_quota_gb`, `block_batch_minutes`, `factory2_enabled`; validate in `patchSettings` (reject unknown keys and out-of-range/non-numeric values with 400).
- Acceptance: tests assert `patchSettings` rejects `factory2_enabled='yes'` and `transcript_quota_gb='abc'`; no settings key literal remains outside the registry.
- Depends on: none.

### B8. Remove dead code and wire or delete unused exports
- Files: `app/daemon/run_messages.ts`, `app/daemon/archive.ts`, `app/shared/account.ts`, `app/daemon/tools.ts`, `app/daemon/limits.ts`, `app/web/api.ts`, `test/run_messages.test.ts`.
- Work: delete the `run_messages.ts` `archiveRun` stub (`{ok:false, reason:'m3_todo'}`) and its test, re-exporting `archiveRun` from `archive.ts` if a single import site is wanted. Delete or wire each unused export: `accountKey`, `goalStatusForFilter` (call it from `listGoals`, see B11), `prBaseBranch`, `isBlockTopic`, `canAutoResume`/`probeDelayMs` (make `probeLimitedGoals` call them). Enforce `DENIED_READ_PATTERNS` (see A1) or delete the list.
- Acceptance: `grep` for each named export shows a production caller or the export is gone; `node --test` still passes.
- Depends on: A1 (deny-list decision).

### B9. Add the real SDK adapter module
- Files: `app/daemon/sdk.ts` (new), `app/daemon/sessions.ts`, `test/sessions.test.ts`.
- Work: add a thin adapter that wraps the real Agent SDK `query()` into the `SdkQueryFactory` interface (`sessions.ts`), validating the assumed message shapes (`system`/`init`/`result`, `rate_limit_event`, `model_usage_since_last_result`) against the installed SDK 0.3.337. Add a smoke test that constructs the adapter without calling the network.
- Acceptance: `grep claude-agent-sdk app/` shows the adapter import; the smoke test passes; no live-SDK call is made by any test.
- Depends on: none. Blocks: D1 (live SDK test).

### B10. De-duplicate hot paths and centralise magic numbers
- Files: `app/shared/types.ts` (or `app/daemon/machine.ts`), `app/daemon/main.ts`, `app/daemon/questions.ts`, `app/daemon/expansion.ts`, `app/web/api.ts`, `app/daemon/ops.ts`, `app/daemon/run_messages.ts`, `app/web/sse.ts`, `app/web/server.ts`.
- Work: export `ACTIVE_GOAL_STATUSES` and build every `IN (…)` clause from it (7 occurrences today); make `runSession` call the existing `spentTodayUsd`; extract `buildSessionPrompt(role, goal, knowledge)` and `dependenciesDone(tasks, task)` helpers; move scattered literals into named constants next to the existing ones (step cap 12 in `runGoalStep`, task `attempts >= 2` vs `fixRounds >= 2`, probe count literal `3` → `MAX_AUTO_RESUME_PROBES`, SSE poll 1000ms, body limit 1 MiB, `LIMIT 200`, preview 300 chars); unify the two "2" retry/fix limits or document why they differ.
- Acceptance: `grep` for the literal status list shows one definition site; `node --test` passes unchanged.
- Depends on: none.

### B11. Schema hygiene and migration fixes (003 migration)
- Files: `app/shared/schema/migrations/003_init.sql` (new), `app/shared/db.ts`, `app/web/server.ts`, `scripts/migrate.ts` (new, or a `--migrate` flag on the daemon).
- Work: add a 003 migration with the missing indexes (`plans(goal_id)`, `tasks(plan_id)`, `runs(factory_id, started_at)`, `artifacts(goal_id, kind)`, `knowledge(status)`, `events(kind, ts)`); either add `ON DELETE` actions or document a "never delete, only cancel" rule; drop or use the unreferenced `v_goal_cost` view; fix `migrationPath` to `String(version).padStart(3, '0')` (it produces `0010_init.sql` for version 10 today); add a migration runner that does not depend on starting the web process.
- Acceptance: 003 applies cleanly on a v2 DB; `node --test` migration tests pass; `npm run start:daemon -- --migrate` (or the script) applies pending migrations without the web server.
- Depends on: none.

### B12. Add HTTP-level tests and validate API inputs
- Files: `test/dashboard.test.ts`, `test/m5.test.ts`, `app/web/api.ts`, `app/web/server.ts`.
- Work: add HTTP-level tests for login, CSRF, and write-auth using `createWebServer` on an ephemeral port (today the tests call `api.*` functions directly, never over HTTP). Validate `listGoals` `status` via the existing `goalStatusForFilter` (return 400 on invalid) and validate `from`/`to` with `Date.parse` in `listEvents`/`accountUsage`/`getUsage`. Truncate `insertEvent` `data` JSON to 4 KiB.
- Acceptance: new HTTP tests pass; an invalid `status` query returns 400 instead of zero rows.
- Depends on: A4/A7 (auth behaviour being tested).

### B13. Split the oversized modules (low priority, after B1–B12)
- Files: `app/web/api.ts` (1,916 lines), `app/daemon/main.ts` (1,477 lines).
- Work: split `api.ts` by resource (goals/plans, inbox/requests, accounts/usage, ops/templates) behind a shared `helpers.ts`; split `main.ts` `runGoalStep` stages into `stages.ts`. Keep exports stable so existing tests do not move.
- Acceptance: `node --test` and `npm run typecheck` pass with no test changes; no file in `app/` exceeds ~800 lines.
- Depends on: B1–B12 (do not refactor around moving code).

## Phase C — Design/UX polish (make it attractive)

Do C1–C3 first; they are the first-run experience. C4 (design tokens) is a prerequisite for C5 (dark mode).

### C1. Fix the first-run dead end: operator token
- Files: `README.md`, `scripts/install.sh`, `app/web/public/index.html`, `docs/agent/m2.md`.
- Work: add `FACTORY_OPERATOR_TOKEN` to the README env table with a one-line instruction ("generate with `openssl rand -hex 32`, export before starting the web server"); have `install.sh` print it as a manual step when the variable is unset; link the login form's hint (in the UI language; translation: "An operator token is required for write actions") to that instruction.
- Acceptance: following README + install.sh exactly, a new user can log in and register a goal without guessing; `grep FACTORY_OPERATOR_TOKEN` shows README, install.sh, server.ts, and m2.md.
- Depends on: none.

### C2. Add a built-in example goal and a 3-step first-use checklist
- Files: `README.md`, `app/web/public/index.html`, `scripts/seed-demo.ts` (new, optional).
- Work: ship one built-in template (the README one-line goal used in M1 verification) or add an "example" link in the goal form that fills in a sample title/body; add a 3-step "getting started" checklist to README (1. set token, 2. start web + daemon, 3. register the example goal); ideally add a `npm run seed:demo` script that creates the practice goals shown in the screenshots.
- Acceptance: a fresh install shows the example template in the templates screen; the README checklist exists; a new user can reach a plan-review screen from a blank install in under 5 minutes.
- Depends on: C1.

### C3. Explain the approval gate in the UI
- Files: `app/web/public/index.html`.
- Work: above the Approve/Reject buttons on the plan-review screen, add one line in the UI language (translation: "Approving creates the tasks and starts the goal immediately. Rejecting sends it back to planning."); add a confirmation step on Approve; make the reject-note input required before Reject is enabled, or label it optional explicitly.
- Acceptance: screenshot of the plan-review screen shows the consequence line and the confirm step; a misclick on Approve does not start agent work.
- Depends on: none.

### C4. Introduce CSS design tokens
- Files: `app/web/public/index.html`.
- Work: introduce ~10 CSS variables at `:root` (`--bg`, `--surface`, `--border`, `--text`, `--muted`, `--accent`, `--danger`, `--success`, `--warn-bg`, `--danger-bg`, `--radius`, spacing scale) and replace all hard-coded hex literals (`#222`, `#ddd`, `#eee`, `#f0f0ee`, `#f6f6f4`, `#777`, `#c0392b`, `#2e7d32`). Darken `.muted` from `#777` (≈4.47:1) to `#666` (≈5.7:1) while doing this.
- Acceptance: `grep` for `#222` / `#ddd` in the stylesheet shows only the variable definitions; `.muted` contrast is ≥4.5:1; screenshots at 1280px look unchanged except the muted text.
- Depends on: none. Blocks: C5.

### C5. Add dark mode
- Files: `app/web/public/index.html`.
- Work: add a `prefers-color-scheme: dark` variant via the CSS variables from C4 (dark page/section backgrounds, light text, same accent colours). No toggle needed for v1; respect the OS setting.
- Acceptance: with the OS in dark mode, the overview screen renders dark backgrounds with readable text (screenshot); light mode is unchanged.
- Depends on: C4.

### C6. Fix the kanban board
- Files: `app/web/public/index.html`, `app/web/api.ts`.
- Work: collapse the board to at most 5–6 columns (merge `planning`+`plan_review` into "Planning", `reviewing`+`fixing` into "Review/Fix"; `paused`/`limited`/`failed`/`cancelled` already share `stopped`), or keep 10 columns with a visible fade + arrow, a column-count indicator, and `scroll-snap` so the overflow is discoverable.
- Acceptance: at 1280px the board is usable without hidden columns, or the scroll affordance is visible in a screenshot; no column is cut off mid-way without a cue.
- Depends on: none.

### C7. Fix inbox affordances and empty states
- Files: `app/web/public/index.html`.
- Work: give `plan_approval` rows an inline "Review" primary button and a one-line header under the inbox title explaining each kind and what happens on action (in the UI language; translation: "Answering a question lets the daemon resume · Blocks are batched every 10 minutes · Approved knowledge goes into later prompts"); note that plan approval is reviewed directly, not batched. Add the existing "empty" fallback to the goals list, inbox, and the four goal-detail tables, with a next-step line when empty (in the UI language; translation: "Register a goal and it will appear here" / "No requests to handle").
- Acceptance: a fresh install (zero goals, zero inbox items) shows an "empty" message plus a next-step line on every screen; the inbox header line is visible in a screenshot.
- Depends on: none.

### C8. Add loading, per-section error, and retry states
- Files: `app/web/public/index.html`.
- Work: add a static "Loading…" placeholder inside `<main>` in the HTML itself; wrap the runs/events/attachments fetches like PR/diff (per-section error text, not a page wipe); add a "Retry" button on the error view; skip re-render while an input in `#app` has focus (SSE re-renders currently replace content mid-typing).
- Acceptance: a slow first load shows the loading placeholder; a failing runs fetch shows a per-section error with a retry button and the rest of the page intact; typing in a form is not interrupted by an SSE refresh.
- Depends on: none.

### C9. Fix navigation and format raw data
- Files: `app/web/public/index.html`.
- Work: at ≤640px, collapse the 11-link header nav into a horizontally scrollable row (`overflow-x:auto; flex-wrap:nowrap`) or a `<details>` menu; at all widths, give the inbox link an attention state (bold when attention > 0) and consider grouping secondary links (Templates / Rules & Knowledge / Settings) under one "Manage" entry. Format bytes human-readably (196 KB, 297 B / 20 GB) on the ops screen; render transcript message bodies as plain text when the payload is a single `{"text": …}` object, with role-based labelling; shorten table timestamps to `12-10 07:02` (full value on hover/title).
- Acceptance: at 640px the nav fits in one scrollable row; the ops screen shows no bare byte counts; a transcript screenshot shows plain message text, not JSON braces.
- Depends on: C4 (tokens make the nav state cheap).

### C10. Accessibility pass
- Files: `app/web/public/index.html`.
- Work: wrap every input in a `<label>` (or add `aria-label`); add a visible `:focus-visible` outline rule; add `aria-live="polite"` to the inbox badge and error/message spans; add a one-line legend for the inbox age tints (in the UI language; translation: "Orange after 30 minutes, red after 2 hours"); add `aria-label` to batch checkboxes; translate the raw English status slugs (`plan_review`, `ready_to_merge`) to Korean labels in the goals/kanban tables.
- Acceptance: a keyboard-only pass can complete goal registration and plan approval with a visible focus ring; a screen reader announces field names for the goal title, budget, and inbox answer boxes; no status slug appears untranslated in the UI.
- Depends on: none.

### C11. Verify attention signals in a live browser
- Files: `app/web/public/index.html` (verify only; change only if broken).
- Work: in a live browser, confirm the tab-title count `(N) AI factory` and the favicon dot appear when attention > 0; make the inbox badge slightly larger/bolder when count > 0 if it is hard to spot.
- Acceptance: a live-browser check (not a static screenshot) confirms title and favicon signals; the result is recorded in `docs/agent/m2.md`.
- Depends on: a running dashboard (Phase D environment).

## Phase D — Verification on real hardware (live SDK, real PR, iMac install, daemon-kill test)

Phase D is not optional polish: several Phase A/B fixes can only be proven here. Run it on the iMac (Apple M4, 24GB) after Phases A–C are pushed.

### D1. Live SDK connection test
- Files: `app/daemon/sdk.ts` (B9), `app/daemon/main.ts`, `test/loop.test.ts`.
- Work: run the daemon against the real Claude account on a practice goal (the README one-line goal on a local practice repo first, then a real repo). Confirm `query()` returns the assumed message shapes, `accountInfo()` returns the expected account, cost-share accounting (`since_last` → `delta` → `first`) matches the dashboard, and the A1 deny-list is honoured by the real SDK.
- Acceptance: a practice goal reaches `ready_to_merge` with a real SDK session; the dashboard shows the run with cost and account; the deny-list test passes against the live session (a denied `Read` is rejected).
- Depends on: A1, A2, A3, B9. Blocks: D2, D3.

### D2. Real PR on GitHub
- Files: `app/daemon/main.ts`, `app/daemon/git.ts`.
- Work: with B1 fixed, run a real goal on `nicement/ai-factory` (or a practice repo on GitHub), let the daemon push the work branch and create the PR, and verify the PR card, diff view, and merge detection against the real PR.
- Acceptance: a real PR exists on GitHub created by the daemon; the dashboard PR card shows it; merging it on GitHub moves the goal to `done` with a retrospective run.
- Depends on: B1, D1.

### D3. iMac install and launchd branch decision
- Files: `scripts/install.sh`, `app/daemon/launchd.ts`, `docs/agent/m3.md`.
- Work: run `scripts/install.sh` on the iMac; decide the launchd branch (A/A′/B/C/D) by the documented checks (keychain after reboot, `~/.claude/.credentials.json`, `claude setup-token`, auto-login); install the launchd plists for the chosen branch; run `pmset` (`sleep 0, autorestart 1`) if supported.
- Acceptance: the daemon and web server survive a reboot and a logout/login cycle; `launchctl list` shows both services; the branch decision is recorded in `docs/agent/m3.md`.
- Depends on: B2 (loop timer), A10 (plist escaping). Blocks: D4.

### D4. Real daemon-kill resume test
- Files: `app/daemon/main.ts`, `test/resume.test.ts`.
- Work: start a goal, kill the daemon mid-run (`kill -9`), restart it, and verify the goal resumes to completion (the M3 criterion, so far only verified by unit tests and the fake-SDK loop).
- Acceptance: the killed run is closed cost-unknown, a `resume_restart` run is created from the last `session_id`, and the goal reaches `ready_to_merge` without manual intervention.
- Depends on: B2, B3, D3.

### D5. Full regression pass and fresh screenshots
- Files: `test/`, `docs/screenshots/` (local-only, never pushed).
- Work: run `node --test` (expect 125+ tests, 0 fail) and `npm run typecheck` (exit 0) on the iMac; re-capture the 8 dashboard screenshots at 1280x800 with demo data and verify the Phase C changes visually (kanban, plan review, inbox, empty states, dark mode).
- Acceptance: tests and typecheck pass on the iMac; new screenshots exist locally and show the fixed kanban, the plan-review consequence line, and the inbox header; the old screenshots are replaced, not pushed.
- Depends on: A–C, D1–D4.

## Non-goals (explicitly out of scope)

- **Deployment:** ai-factory deploys nothing. Out of scope, unchanged.
- **Merge automation:** merge stays a manual owner action on GitHub. The daemon stops at PR creation.
- **External notifications:** no Slack, ntfy, or email. Web push was out of scope here too; the owner added it on 2026-12-23 (see `docs/ux-improvement-plan.md`).
- **Public exposure:** the dashboard stays bound to 127.0.0.1; external access is via Tailscale only. No `0.0.0.0` binding, no UPnP, no public URL.
- **Per-goal parallel tasks:** plan chapter 7 says parallel tasks come after M4; still out of scope for this plan.
- **CI status in the dashboard:** out of scope for this plan. The owner added it, with automatic fixes for failed checks and conflicts, on 2026-12-23 (see `docs/ux-improvement-plan.md`).
- **Transcript search:** classified as "later" in the plan; still out of scope.
- **Multi-user / multi-account:** one owner, one Claude account, one daemon. No teams, no roles beyond owner/viewer.
- **New product features:** anything not listed above (for example a mobile app, a hosted service, or an MCP server) is optional and needs a separate decision; do not build it as part of this plan.

## How to work through this plan

1. Do Phase A in order (A1–A3 together, then A4–A6, then A7–A13). Push after each item with the usual rules: no comments in code, no AI attribution in commit messages, `agent.md` under 200 lines.
2. Do Phase B in parallel with Phase C where dependencies allow; B1–B4 block Phase D, so finish them before booking iMac time.
3. Do Phase D on the iMac in one session (D1 → D2 → D3 → D4 → D5), because D3 and D4 need the machine and the account in one place.
4. After each phase, update `agent.md` status lines and the phase's `docs/agent/*.md` file, and re-run `node --test` + `npm run typecheck` before pushing.
