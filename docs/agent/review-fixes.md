# Review fixes (2026-12-23)

Behavior changed after the full code review. Each section states the current rule.

## Report goal detection

`goalRequiresReportDeliverable()` in `app/daemon/tools.ts` forces a report in this order:

1. The text forbids a PR or code changes ("PR 만들지 마", "코드는 수정하지 마"): always a report.
2. The text asks to build or fix a feature, screen, button, page, API, or bug: never forced to a report, even when it contains "보고서".
3. The request itself ends in writing a report or plan ("보고서를 작성해줘", "분석만 해줘"): a report.

Anything else is left to the planner's `deliverable`, which the owner sees before approval.

## Budgets

- A goal budget counts every run of the goal. When it is used up, no session starts and the goal moves to `waiting_human` with a card. The owner changes the budget on the goal detail screen and restarts. Restarting without raising it brings the same card back, and the master does not auto-resolve that card.
- Each Claude session also gets `maxBudgetUsd`, the smaller of what is left for the goal and for the factory today. One turn can still exceed it, and parallel tasks each get the full remainder.
- Codex, Gemini, and Antigravity report tokens but no price. Their cost is estimated with `other_input_usd_per_mtok` (default 3) and `other_output_usd_per_mtok` (default 15); cached input counts at 10%. The defaults are placeholders, not a price list. Set both to 0 for flat subscriptions. These runs keep `cost_source = 'unknown'`.
- A session stopped by the owner returns no cost, so its spend is missing from the totals.

## Owner controls

- Pause, cancel, and factory stop are checked every second while a session runs. The session is aborted, its run is stored with `result_subtype = 'interrupted'`, and the control is applied right away. Factory pause still only blocks new dispatches.
- A running `verify_cmd` is stopped as well, and the task goes back to `todo`.
- Resume sends `resume_to: "auto"`, which returns the goal to the stage it was paused in instead of planning again.

## Rule settings

| Setting | Effect |
|---|---|
| `rule_gate_mode` | `enforce` (default) waits for plan approval. `observe` runs at once and records a `gate` event for each plan that would have waited. `off` runs at once without a record. |
| `rule_max_fix_rounds` | Number of automatic fix rounds after a review asks for changes. Default 2, as in plan chapter 6. Before this fix only one round ran. |
| `rule_report_no_pr` | When off, report goals push the report files and open a PR. A goal that forbids a PR still gets none. |
| `rule_agent_add_steps` | When off, the planner is told not to add verification or security tasks on its own. |
| `provider_master` | Provider for master sessions: comments, blocks, triage, integration check, retrospective. |

These settings were stored but ignored before. Check the stored values before updating: a gate mode saved as `observe` or `off` now takes effect.

A fix the master orders during the integration check now runs before the PR is created and does not use up a review round.

## Update script

`scripts/refresh.sh` runs in this order: pull, dependencies, tests and type check, backup, migration rehearsal on a copy, migration, restart.

- The backup uses `scripts/backup.ts` (VACUUM INTO plus an integrity check). A plain `cp` missed data still in the WAL file.
- A failure before the real migration rolls the code back and leaves the database unchanged.
- If the real migration fails after the rehearsal passed, the script prints the backup path. It does not restore it, because the running services still hold the database open.

## Plan checks and scope

- Low-risk auto-approval needs exactly one implement task that owns exactly one ordinary file. Directories, globs, dotfiles, `package.json`, lockfiles, Dockerfiles, migrations, and `.sh`, `.sql`, `.yml` files wait for the owner.
- `verify_cmd` must be able to fail. For code, `ls`, `cat`, and read-only `git` commands are rejected; for reports, `ls FILE` and `cat FILE` are allowed. `grep` needs a real pattern and a file. An open plan with a rejected command must be edited or replanned.
- Plans may contain only `implement` and `verify` tasks. The `fix` and `review` kinds were accepted before but never ran.
- After a task passes `verify_cmd`, the daemon compares the files changed against the base branch with `owned_paths`. Files inherited from dependency branches do not count, and owning `package.json` covers its lockfile.
- With `rule_gate_mode = enforce`, an implement task that changed other files stops the goal with a card. Restarting asks the session to restore them; answering "범위 허용" allows them for that goal. `observe` only records a `scope` event, and `off` skips the check. Fix tasks are recorded but not stopped, because a review or the owner may ask for another file.

## Assumptions and decisions

- The review prompt lists every assumption not judged yet with its `decision_id`. `judgeAssumptions()` stores the verdicts; only listed assumptions can be judged.
- A rejected assumption turns the review into `changes`, even when the verdict was `pass`, and its reason becomes part of the fix task.
- `lookup_decisions` returns enabled owner rules and active decisions of the same goal and repository, filtered by topic. Decisions of other repositories are not shown. It used to answer only "recorded".

## Goals in parallel

- The daemon loop advances all active goals at the same time. `max_parallel` still caps sessions across the account and per factory; a session over the cap is retried within about 30 seconds.
- While goals run, the loop looks every 5 seconds for newly queued, approved, or resumed goals and starts them. After 30 minutes it stops admitting so the loop can end.
- Comments, blocks, triage, limit probes, and merge checks still run once per loop, before or after the goals. They wait for the running goals to finish.
- `verify_cmd` and its `npm ci` run asynchronously, so one goal's tests no longer freeze the others.

## Codex sessions

- Codex gets the factory tools through `app/daemon/factory-mcp-stdio.ts`, passed with `-c mcp_servers.factory.*`. Only that server is auto-approved; other approvals are refused. Tool names and schemas come from `app/daemon/factory_tools.ts`, shared with the Claude SDK server.
- Only tool calls that completed count as submissions. The planner runs with the read-only Codex sandbox, other roles with `workspace-write`.
- Sessions resume with `codex exec resume`. Resumed usage is a running total, so the daemon stores the difference. A session id is reused only by the provider that created it.
- Gemini and Antigravity have no factory tools here, so they cannot submit plans or reviews. When one is chosen for the planner, master, or review role, Claude runs instead and a `provider` event is recorded. They still work for implement, fix, and verify.
- Checked with codex-cli 0.180.0 against a mock model, not with a real OpenAI account.
