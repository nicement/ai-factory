# Multi-provider design

Goal: run goals with Claude, Codex, Gemini, and Antigravity CLIs side by
side, without weakening the approval gate or cost tracking.

## How it works today

- Settings shows a list of providers with install and login state. A
  provider that is not connected shows a login button that walks through
  install checks and the login command. There is no per-role assignment.
- The owner writes guidance text describing which provider fits which kind
  of work. The master session reads that guidance and picks a provider per
  task, recording the choice in the task contract.
- The daemon runs each task on the provider the master picked. Every run
  record names the provider that executed it.
- Adapters live in `app/daemon/providers/` (codex, gemini, antigravity).
- Codex can plan and review through the factory tool server; Gemini and
  Antigravity cannot. Current rules: `docs/agent/review-fixes.md`.
  Claude runs through the Agent SDK in `app/daemon/sdk.ts`. All of them
  implement the same `SdkQueryFactory` seam in `app/daemon/sessions.ts`.
- Sandboxed workers cannot commit, because the git directory sits outside
  the worktree. The daemon commits their changes on their behalf.
- Factory tools are exposed over stdio MCP in
  `app/daemon/factory-mcp-stdio.ts` for providers that need them.

## Safety

- The approval gate, worktree boundary, and human merge are unchanged.
  Provider choice never bypasses them.
- Non-Claude providers run in their own sandbox modes, which is weaker
  than Claude's per-tool guard. The worktree boundary is the main defense.
- Cost for non-Claude providers is estimated from tokens with the prices in
  settings, so budgets apply to them. It is an estimate, not a bill.

## Verified

- 2026-12-17: a goal auto-approved as low-risk, the master assigned Codex
  from the owner's guidance, Codex executed the task, the daemon committed,
  review passed, and a merge-ready PR was created.
- Gemini and Antigravity execution are not yet live-verified.
