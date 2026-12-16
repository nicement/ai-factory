# Multi-provider plan

Goal: run goals with Codex or Gemini CLI alongside Claude, selectable per role, without weakening the approval gate or cost tracking.

## Current seam

All execution goes through `SdkQueryFactory.query(request)` in `app/daemon/sessions.ts`. The Claude implementation lives in `app/daemon/sdk.ts` and provides three things other providers must match:

- streaming messages the daemon records as run history
- `canUseTool` guard that blocks dangerous tools before they run
- factory MCP tools (`submit_plan`, `report_block`, and friends) the planner and master call
- model usage with cost in USD

## Provider adapters

Each provider implements the same factory interface in its own file.

### Codex (`app/daemon/providers/codex.ts`)

- Spawn `codex exec --json` in the task worktree, parse JSONL events into run messages.
- Tool guard: Codex has no per-tool callback. Use its sandbox mode (`workspace-write`) plus approval policy `never`, and rely on the worktree boundary. This is weaker than `canUseTool`; secret-file deny-list cannot be enforced inside the session, only by worktree contents.
- Factory tools: Codex supports MCP servers via config. Register the factory MCP server over stdio so `submit_plan` still works. This needs a stdio entry point for the factory tools, which does not exist yet.
- Cost: Codex reports token usage, not USD. Estimate from a price table in settings, marked as estimated in usage views.

### Gemini CLI (`app/daemon/providers/gemini.ts`)

- Same shape: spawn `gemini` headless with JSON output, parse events.
- Tool guard: `--approval-mode` equivalents; same weakness as Codex.
- MCP: Gemini CLI supports MCP servers in settings; register factory tools the same way.
- Cost: token-based estimate, same table.

### Antigravity (`app/daemon/providers/antigravity.ts`)

- Spawn `agy -p <prompt> --output-format stream-json --sandbox`, parse `step_update` and terminal `result` events.
- Login state detection is not yet verified on a real install.

## Settings

- `provider_planner`, `provider_implement`, `provider_fix`, `provider_review`, `provider_verify`, `provider_master`: `claude` (default), `codex`, `gemini`.
- Model settings become per-provider lists; invalid combinations fall back to the provider default and log a warning.
- Onboarding checks each selected provider's CLI login the same way it checks `gh` and `claude`: print the exact command, never log in automatically.

## Onboarding

- Install script asks which providers to enable (Claude always, Codex and Gemini optional). Only enabled providers get CLI presence and login checks; a missing optional CLI is a warning with the install command, not a failed install.
- Login checks follow the existing rule per provider: print the exact login command, never log in automatically, never print or store tokens.
- First-run dashboard: if a role points at a provider that is not logged in, the overview shows one banner naming the provider and the command, instead of failing at first goal.
- Update flow rechecks provider CLIs after update and reports version or login expiry the same way.
- Uninstall or disable a provider in settings returns its roles to Claude and says so before applying.

## UI

- Settings: a provider section above model profiles. Each role row shows provider select, model select filtered to that provider, and login status with the exact login command when missing. Changing a provider never silently changes the model; the row shows what will run.
- Overview: running-agent rows and fleet cards show the provider next to the model, so a mixed fleet is readable at a glance.
- Goal detail: run history entries carry a provider badge; cost shows an "추정" mark for non-Claude runs, and the goal total separates confirmed from estimated cost.
- Every run record names provider and model explicitly, in the goal history, the conversation view, and the archive. A goal that mixed providers shows the mix per task and per stage, not one label for the whole goal.
- Mixing inside one goal is the master's judgment, not a fixed stage mapping. When several providers are connected, the master picks the provider and model per task by purpose: cost, speed, strength at the task kind, current limit state, and past results in this repo. Role settings are the default and the allowed set; the master may choose within the allowed set and records why in the run record. The owner can pin a role to one provider, which removes it from master choice.
- Model strengths are data, not hardcoded opinion. A strengths table in settings lists each connected model with owner-editable notes (for example: large-context review, fast small edits, careful planning) and measured facts from run history: success rate, fix rounds, cost, and duration per task kind. The master reads this table when choosing, and the retrospective updates the measured facts. Owner notes win over measured facts when they conflict.
- The plan approval card lists the master's intended provider and model per task with the reason, so approval covers the mix before anything runs. A mid-goal switch caused by a limit hit is recorded and shown in the goal history, not hidden.
- Usage: cost by provider next to cost by model, same period filter.
- Inbox: intervention cards name the provider when the failure is provider-specific (login expired, CLI missing, limit hit) with the one action the owner must take.
- Goal registration: no provider choice per goal in phase 1. Roles are global settings; per-goal override is a later decision.

## Safety rules that do not change

- Approval gate, low-risk auto-approve, report-goal no-PR, and merge-by-owner stay daemon-enforced for every provider.
- A provider without a tool guard may not run verify or review roles until its sandbox behavior is proven by the evaluation scenarios.
- Cost caps use estimated cost for non-Claude providers; the estimate is shown as estimated wherever cost appears.

## Flow review

Walking one goal end to end, these are the points where a second provider changes behavior:

- Registration and planning: planner prompt assumes Claude tool names and factory MCP tools. Prompts must be provider-neutral; tool names in prompts come from the adapter, not hardcoded text.
- Approval: unchanged. Low-risk auto-approve applies regardless of provider.
- Execution: session resume differs. Claude resumes by session id; Codex and Gemini resume by their own session handles or not at all. A restart mid-task must fall back to a fresh session with history injection, never assume resume worked.
- Limits: limit detection reads Claude `rate_limit_event` messages. Each adapter maps its provider's limit signal to the same shape, including reset time when known; unknown reset keeps the immediate-probe behavior. Limit state is per provider, so a Claude limit does not block Codex roles.
- Fix rounds and review: reviewer on a different provider than implementer is allowed and may be better; the plan records which provider reviewed which commit.
- Verify: `verify_cmd` runs in the worktree, provider-independent. Unchanged.
- PR and merge: daemon-owned. Unchanged.
- Transcripts: redaction runs on recorded messages from every provider; adapters must not write raw provider logs outside the archive path.
- Retrospective and knowledge: provider named in the record so lessons are not attributed to the wrong model.
- Failure taxonomy: CLI missing, login expired, limit hit, and MCP tool failure are distinct intervention reasons per provider, each with its own recovery (install command, login command, wait-and-probe, plan auto-repair).
- Account check: the expected-account guard is Claude-specific today. Each provider gets its own account identity check or an explicit "not checked" state in settings; never silently skip.
- Concurrency: parallel cap stays global, with an optional per-provider cap so one provider's limit does not starve the fleet.
- Tests: adapter tests use recorded event fixtures per provider, the same way the fake SDK works today. No test may require a real provider login.
- Docs: README provider matrix, onboarding guide per provider, and this plan updated at each phase.

## Phases

1. Factory MCP stdio entry point, shared by all providers. Verify Claude still works through it.
2. Codex adapter for implement/fix roles only, behind settings, default off.
3. Evaluation scenarios run on Codex; compare cost and intervention counts with Claude.
4. Gemini adapter, same path.
5. Planner/master on non-Claude only after phase 3 passes.

## Risks

- MCP tool reliability differs per provider; a planner that cannot call `submit_plan` falls back to plan auto-repair, which costs rounds.
- Token-to-USD estimates drift from real billing; caps become approximate.
- Two more CLIs to keep installed and logged in on the operator machine.
