# Phase B — Refactoring (advancement plan, 2026-12-11)

Phase B of `docs/advancement-plan.md`, implemented locally on 2026-12-11, not pushed.
Tests: 175 pass, 0 fail (was 152; one dead stub test removed, 24 new tests added).
`npm run typecheck` exits 0. Schema version is now 4.

## B1 — Execute push + PR creation

`buildPrPayload` in `app/daemon/stages.ts` (moved from `main.ts`) now runs
`git push origin <branch>` and then `gh pr create …` through the injected
`deps.executeGit`, and inserts the `branch`/`pr` artifacts and the `push`/`pr`
events only after both succeed. A failed push or PR creation records an `error`
event, inserts nothing, and returns `{ ok: false }`, so the goal escalates to
`waiting_human`. The loop end-to-end test now asserts the branch really lands
on the origin and the exact `gh pr create` argv is recorded. `buildPushCommand`
and `buildPrCreateCommand` gained optional `repoPath` / `repo` parameters:
push runs as `git -C <repoRoot> push` and PR creation as `gh pr create -R <repo>`
because `executeGit` has no working-directory argument and the daemon's own
working directory is the factory app, not the target repo.

## B2 — Real daemon loop with back-off and graceful shutdown

`startDaemon` now loops `while (!shutdown)`: it runs `runLoop`, waits `pollMs`,
and repeats. An owner action ends the wait early (`ownerActedSince`).
`pollMs` resolves in this order: explicit `maxLoops`/`pollMs`
option, the `daemon_poll_ms` setting, `FACTORY_DAEMON_POLL_MS`, then the
30-second default. SIGINT/SIGTERM set the shutdown flag; the wait is checked
every second so shutdown lands promptly. `maxLoops` bounds the loop for tests.
When no loop dependencies are supplied, `startDaemon` builds production ones
from the database via `buildProductionLoopDeps` (repo root from
`FACTORY_REPO_ROOT` or the working directory, work root from
`FACTORY_WORK_ROOT` or `data/worktrees`); when no account or factory is
configured it still reports `loop=not_configured` and returns. launchd
`KeepAlive` remains only a crash supervisor. Limit probes stay time-gated by
`probeDelayMs`, so the loop never spins probes.

## B3 — Failure containment

`runSession` wraps the SDK `query()` + `accountInfo()` calls in try/catch: on a
throw it finishes the run with unknown cost, marks it hot, records an `error`
event, and returns `error` on the outcome instead of aborting the loop
iteration. A drained result with `is_error`, or a drain error, is also
reported as `outcome.error`, and the planning, reviewing, and task stages treat
it as a task failure (escalate to `waiting_human`). `runLoop` guards each goal
with a per-goal try/catch: an unexpected throw records an `error` event,
transitions the goal with `retry_exceeded`, and continues with the next goal.
`withTransaction(db, fn)` in `app/shared/db.ts` wraps `approvePlan`,
`rejectPlan`, per-task state changes in `runTaskStage`, `buildPrPayload`
artifact inserts, and the multi-statement API writers `patchPlan`,
`batchInbox` (per item), and `createGoal` + `setGoalStatus`.

## B4 — Planning-stage limit handling

`limit` and `escalate` are now valid from `planning` and `plan_review` in the
state machine. A limited planner transitions the goal to `limited` (it used to
be forced to `pause`). A planner that finishes without `submit_plan`, or with
an invalid plan, escalates to `waiting_human` with an `error` event instead of
pausing silently.

## B5 — Implement or remove unimplemented controls

`retry` is implemented in `applyPendingControls`: it resets the goal's failed
tasks to `todo` with attempts 0 and resumes the goal through the machine's new
`retry` event (from `failed` or `waiting_human` only). The resume target is
`payload.resume_to` when valid, otherwise derived from the goal: tasks exist
or the plan is approved means `running`, a plan exists means `planning`,
otherwise `queued`. The task reset and the status change run in one
transaction, and only after the transition is checked valid. Factory controls
are implemented in `applyPendingFactoryControls`, consumed by `runLoop` before
dispatch: `pause` sets the factory to `paused` (dispatch already excludes
paused factories), `resume` sets it back to `idle`, `stop` pauses the factory
and cancels its active goals. No control is marked applied without being
executed; invalid payload JSON is marked `ignored: invalid payload JSON`.

## B6 — Guard JSON parsing and fix getSchemaVersion

`parseJson<T>(text)` in `app/shared/db.ts` returns `{ ok, value, error }` and
is used for plan bodies (`approvePlan`, `patchPlan`), task contracts and
`depends_on` (via `dependenciesDone`), and control payloads. A bad plan body
is rejected with a reason and leaves the plan proposed; a bad task contract
fails the task and escalates the goal; a bad control payload is ignored with a
recorded result. `getSchemaVersion` returns 0 only when the table is missing
and rethrows any other error (verified with a `schema_migrations` table that
has no `version` column).

## B7 — Centralise settings with a typed registry

`app/shared/settings.ts` holds `SETTING_REGISTRY` (`transcript_quota_gb`,
`block_batch_minutes`, `factory2_enabled`, plus `daemon_poll_ms` added for B2)
with type, default, min, and max. `getSetting` / `getSettingNumber` /
`getSettingBoolean` moved here from `archive.ts`; `expansion.ts` and
`questions.ts` import from the registry module now. `patchSettings` rejects
unknown keys and out-of-range or non-numeric values with 400, and writes the
accepted keys in one transaction. No settings key literal remains outside the
registry except the registry itself.

## B8 — Remove dead code

Deleted: the `archiveRun` stub in `run_messages.ts` (the real one lives in
`archive.ts`) and its test, `accountKey` in `account.ts`, `prBaseBranch` and
`isBlockTopic` in `tools.ts`. Wired up: `canAutoResume` and `probeDelayMs` are
now called by `probeLimitedGoals`, and `goalStatusForFilter` is now called by
`listGoals` (invalid status returns 400). `DENIED_READ_PATTERNS` was already
enforced by the Phase A SDK tool guard, so no change was needed there.

## B9 — Real SDK adapter module

`app/daemon/sdk.ts` wraps the installed Agent SDK 0.3.337: `query({ prompt,
options })` maps the daemon's `QueryRequest` (`sessionId` to `resume`, `cwd`,
`allowedTools`, `canUseTool`) onto the real options, and the returned handle
exposes `accountInfo()` and an async iterator of messages. Result messages
are normalised: the SDK's per-model `modelUsage` record is flattened into the
daemon's flat usage shape. One finding: SDK 0.3.337 has no
`model_usage_since_last_result` field, so cost accounting with the real SDK
uses the `delta` / `first` paths of `computeRunCost`, never `since_last`.
`permissionMode` is left at the SDK default; Phase D must verify at runtime
that the deny-list is honoured. The smoke test constructs the adapter without
any network call, and `buildProductionLoopDeps` is covered by the B2 loop
test.

## B10 — De-duplicate hot paths and centralise magic numbers

`ACTIVE_GOAL_STATUSES` lives in `app/shared/types.ts`; every active-goal
`IN (…)` clause is built from `ACTIVE_GOAL_STATUS_SQL` in `db.ts` (daemon
dispatch and load counts, web overview, factories, and usage budgets).
`runSession` calls the existing `spentTodayUsd` instead of its own inline
query. `buildSessionPrompt(role, goal, knowledge)` builds planner and review
prompts. `dependenciesDone(tasks, task)` replaces the inline dependency check
in `runTaskStage`. Named constants: `MAX_GOAL_STEPS` (12), `MAX_TASK_ATTEMPTS`
(2), `MAX_FIX_ROUNDS` (2, in the machine), `MAX_AUTO_RESUME_PROBES` (3, now
used by the probe message), `SSE_POLL_MS` (1000), `BODY_LIMIT_BYTES` (1 MiB),
`RUN_LIST_LIMIT` (200), `MESSAGE_PREVIEW_CHARS` (300). The two "2" limits
stay separate constants on purpose: task attempts and fix rounds count
different things.

## B11 — Schema hygiene and migration fixes

Migration `004_init.sql` adds indexes on `plans(goal_id)`, `tasks(plan_id)`,
`runs(factory_id, started_at)`, `artifacts(goal_id, kind)`, `knowledge(status)`,
and `events(kind, ts)`; drops the unreferenced `v_goal_cost` view; and
rebuilds the `controls` table to add `stop` to the action CHECK (the same
pattern 002 used for `purge_transcripts` — the factory-control API already
accepted `stop`, but the CHECK would have rejected it). `migrationPath` now
pads with `String(version).padStart(3, '0')` instead of the `00${version}`
prefix that would have produced `0010_init.sql` for version 10. Migrations
no longer depend on the web process: `npm run migrate` (`scripts/migrate.ts`)
and `node app/daemon/main.ts --migrate` both apply pending migrations through
the shared `applyPendingMigrations`. `LATEST_SCHEMA_VERSION` is 4.
Deletion rule (documented, no `ON DELETE` added): rows are never deleted, only
cancelled, so no cascading delete is needed.

## B12 — HTTP-level tests and API input validation

HTTP tests in `test/dashboard.test.ts` cover login success and failure,
unauthenticated reads (401, including the SSE stream), a write without a CSRF
token (403), and a write with one (201). Input validation: `listGoals`
rejects an unknown `status` (400) via `goalStatusForFilter` and validates
`from`/`to`; `listEvents`, `accountUsage`, and `getUsage` validate `from`/`to`
with `Date.parse` (400 on garbage); `listEvents` gained `from`/`to` filters.
`insertEvent` truncates event `data` JSON to 4 KiB (`EVENT_DATA_MAX_BYTES`).

## B13 — Split oversized modules

No file under `app/` exceeds ~800 lines anymore. `app/web/api.ts` (2,023
lines) split into `helpers.ts` (shared result/param helpers),
`goals.ts`, `plans.ts`, `usage.ts`, `catalog.ts` (rules, knowledge, repos,
operators, settings), `kanban.ts`, and `ops.ts` (templates, attachments,
operations); `api.ts` (440 lines) keeps overview, inbox, factories, runs, and
events and re-exports the rest, so `server.ts` and all existing imports keep
working. `app/daemon/main.ts` (1,859 lines) split into `core.ts` (primitives:
paths, schema check, events, goal status, controls, plan approval, verify
helpers), `runsession.ts` (`runSession`), `stages.ts` (`runGoalStep`,
`runTaskStage`, `buildPrPayload`), and `loopops.ts` (restart resume, limit
probes, block batches, merge checks); `main.ts` (259 lines) keeps `runLoop`,
`startDaemon`, `resolvePollMs`, and the CLI, and re-exports the moved
functions. `app/web/public/index.html` (865 lines) split into `index.html`
(71 lines) and `app.js` (795 lines), served at `/app.js` by the web server;
the CSP already allows `script-src 'self'`.

## Deviations from the plan

- B3 cited `LATEST_SCHEMA_VERSION` as living in `app/shared/db.ts`; it lives
  in `app/daemon/core.ts` (moved from `main.ts`) and is re-exported from
  `main.ts`, same as the Phase A note.
- B5: the factory `stop` action required the 004 CHECK change; without it
  the existing factory-control API endpoint would have failed on `stop`.
- B7: the registry has four keys, not three — `daemon_poll_ms` was added so
  B2's poll interval has a settings source. Precedence is override >
  settings > env > default.
- B9: no `model_usage_since_last_result` in SDK 0.3.337 (see above);
  `permissionMode` left at the SDK default pending Phase D verification.
- B10: `dependenciesDone` treats a dependency that is not in the current
  stage's task list as satisfied. A strict version broke the expansion tests:
  a `verify` task depends on an `implement` task by key, and the verify stage
  only loads verify tasks. This preserves the previous inline behaviour.
- B11: the plan said 004 applies on a v2 database; the actual base is v3
  after Phase A. `ON DELETE` actions were not added; see the deletion rule
  above.
- B13: the plan's "~800 lines" cap is met for every file under `app/`,
  including `app.js` at 795 lines.
