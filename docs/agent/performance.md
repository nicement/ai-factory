# Better performance with less code

Small is fast. Below are the items taken from the plan that raise performance without adding code. This is the full text behind the summary in agent.md.

## 1. The daemon decides; the LLM only thinks

- The deterministic daemon owns the flow: state transitions, dispatch, task order, push/PR, cleanup, and limit handling. The LLM is used only for planning, implementation, review, and retrospectives (plan chapter 1).
- Only this guarantees restart recovery, cost caps, and approval gates. If the LLM owned the flow, it would repeat work, exceed limits, and run without approval.
- Implementation: `app/daemon/machine.ts` is pure functions. The transition table is pinned by tests. State changes go through this function only.

## 2. Two dependencies only: the Agent SDK and zod. No build, no framework

- The only runtime dependencies are the Agent SDK and zod. Do not add another without a strong reason. Everything else uses the `git` and `gh` already installed (plan chapters 1–2).
- The dashboard is the Node `http` module + one static HTML page (vanilla JS) + SSE. No framework, no build (M2).
- Node's built-in type stripping runs `.ts` without a build. The conditions are [M0-13].
  - `"type": "module"` in `package.json`, `.ts` extensions on import paths, `import type` for type-only imports
  - No `enum`, `namespace`, or parameter properties
  - `tsconfig.json`: `erasableSyntaxOnly`, `verbatimModuleSyntax`, `rewriteRelativeImportExtensions` on. `tsc` is used for type checking only.
  - Tests run with `node --test`.
- Fewer dependencies and no build step mean faster install, startup, and debugging, and fewer failure points on the iMac.

## 3. Narrow tools per role, small prompts

- Tools per role (plan chapter 10):
  - Planner: Read, Glob, Grep, Bash (mostly reads) + planner tools
  - Implement / fix / verify: Read, Glob, Grep, Edit, Write, Bash + sub-session tools
  - Review: Read, Glob, Grep, Bash + `submit_review`, `lookup_decisions`
  - Banned everywhere: `git push`, `gh`, `sudo`, `rm -rf /`, `curl`/`wget`, WebFetch, WebSearch. Push and PR are done by the daemon only.
- `allowedTools` only sets what is auto-approved; it does not reduce the tools shown. The visible tools themselves must be narrowed per role, or tokens and misfires grow.
- `systemPrompt` is `{ preset: 'claude_code', append: factory rules + approved knowledge + rules summary }`. Knowledge injection uses approved items only, newest first, within about 2,000 tokens (plan chapter 12). Unapproved items are injected nowhere.
- `settingSources: ['project']`, `strictMcpConfig: true`, and `ENABLE_CLAUDEAI_MCP_SERVERS=false` turn off the claude.ai connector MCP. M0 confirmed 0 connectors.

## 4. Never ask the same question twice

- The decision log is the cache. At session start, the goal's `active` decisions go into the prompt, and while running they are looked up with `lookup_decisions`. A topic answered once is never asked again (plan chapter 9).
- Reversible work proceeds with `record_assumption` recording the assumption, and the assumption is judged in review. Only the blocked task stops; tasks with no dependency keep running.
- Blocks are batched. Rules, then the cache (decisions), are tried first, and what remains is collected for 10 minutes (`settings.block_batch_minutes=10`) and handed to one planner run. Sub-sessions never ask the human directly.
- The initial rules are used as recommended: no new dependencies, no formatter/linter config changes, no migration creation (human confirmation).

## 5. Store only each run's share of cost. Summing cumulative values doubles it

- A resumed run's `total_cost_usd` and `modelUsage` are session cumulative values [M0-4]. Storing them as-is and summing double counts.
- Each run's share is decided in this order (plan chapter 7).
  1. If `model_usage_since_last_result` exists, use its `costUSD` and token totals (`cost_source='since_last'`). It is not in the type definitions, so handle its absence.
  2. Otherwise use the difference from the same session's previous run's recorded `session_cost_cum_usd` (`'delta'`). For the first run, use the value as-is (`'first'`).
  3. A run aborted with no result is `cost_source='unknown'`, `cost_usd=NULL`. The screen notes that this share may be caught in the next resume run's difference.
- Token columns are filled from `modelUsage` (this run's share), not from `usage` (the main loop only). With a subscription login, this amount is a usage indicator, not the actual billed amount.
- The daily budget is not left to the SDK. The daemon sums `runs.cost_usd` itself and does not start a new run once a factory's `daily_budget_usd` or the goal's `budget_usd` is used up.
- A task budget (`maxBudgetUsd`) can be exceeded by one turn. The check happens after the API call finishes, so that turn's tools already ran. Set task budgets with room to spare.

## 6. Do not trust "done". Verify with verify_cmd

- Completion is not decided by the session saying "done". The daemon runs `verify_cmd`, and only a pass makes the task done (plan chapter 7).
- The daemon rejects a plan whose contract is empty. `acceptance`, `scope_in`·`scope_out`, `owned_paths`, `defaults`, `verify_cmd`, and `topics` must not be empty.
- A plan is rejected when tasks that could run in parallel have overlapping `owned_paths`.

## 7. Keep SQLite small and touch it in one place only

- Driver code lives in one file only, `app/shared/db.ts`. If it is ever swapped for `better-sqlite3`, only this file changes.
- `journal_mode=WAL` is set once in the 001 migration (it stays in the DB file). `foreign_keys` and `busy_timeout` must be set again per connection. Writing them in the migration SQL applies them to that connection only [M0-12].
- `open()` does `new DatabaseSync(path, { timeout: 5000 })` + `PRAGMA foreign_keys = ON;` for every connection. In M0, 4 processes writing 1,600 rows at once produced no errors. With `busy_timeout=0`, most writes failed with `database is locked`.
- Costs are stored in `runs` only. Costs for `goals` and `tasks` are computed by views (`v_account_usage`, `v_goal_cost`), never stored twice.

## 8. Redact before storing, and do not leave transcripts in the hot DB for long

- As soon as the daemon receives a message, it runs `redact()` and stores it in `run_messages` one row at a time. Redact before storing is the rule (plan 11A).
- Three layers: (1) block reads of secret files — `.env*`, key files, credential files, and `printenv`·`env` are denied. (2) Replace known secret values verbatim — environment variable values whose names contain `TOKEN|KEY|SECRET|...` and are 8 characters or more, the `gh auth token` value, and `.env*` values in the worktree. (3) Replace by shape — `sk-ant-`, `gh[pousr]_`, `github_pat_`, `AKIA`, `xox`, JWTs, PRIVATE KEY blocks, credentials in URLs, and similar. The rule bundle is versioned and recorded in `runs`.
- Redaction tests live in `test/redact.test.ts`. Samples for each secret type and samples that must not be redacted (hashes, UUIDs, ordinary code) must both pass.
- When a run ends it becomes `hot`, and when the goal ends or 24 hours pass it is archived to `data/transcripts/YYYY/MM/run-<id>.jsonl.gz` and becomes `archived`. `run_messages.body` is set to NULL and only metadata remains. This keeps the DB small so backups and queries stay fast.
- The cap is `settings.transcript_quota_gb` (default 20GB). Above 80% it is an attention signal; above 95% no new run starts. Nothing is deleted automatically.

## 9. Model choice alone does not determine performance

- This system is based on Muse Spark 1.3. Against the M0/plan baseline of 1.2, tool calls are down about 20% and tokens about 25%. A better model finishes the same work with fewer calls and tokens.
- Even so, real performance is not decided by the model name alone. Repo access, instruction clarity, PR diff size, and how complete the plan contract is decide how it feels.
- So to gauge performance, running one small real PR is more accurate than a benchmark number. Every run records account, factory, session, cost, and tokens, so after a run the numbers can be compared.
