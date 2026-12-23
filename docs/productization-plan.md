# Productization Plan

## Goal

Shareable quality, not necessarily paid. Another developer can install it, run a first goal, and understand the safety model without the owner present.

## Positioning

A self-hosted AI agent factory for a single operator. Bring your own Claude
subscription. The daemon enforces the approval gate, parallel execution, and
PR creation; merging stays with the owner. No deployment, no telemetry.
The only outside notification is opt-in web push to the owner's devices.

Differentiation: safety and judgment structure, not scale. Master sessions
pre-judge questions, decision cache and history prevent repeat questions,
report goals and diff-comment fix flows are built in.

## Current state

About 40% toward a product. Core flow, approval gate, parallel execution,
dashboard, install/update, and security basics are done and live-verified on
the owner's MacBook. 251 tests pass.

## Phases

### P0: Operational proof

- Daemon kill-resume verification on real hardware.
- Always-on install verified on Windows, Linux, and iOS access via the dashboard.
- Report goal live verification: finishes with no PR.
- Cleanup automation for accumulated worktrees.

### P1: Packaging

- One-command install on Windows and Linux; dashboard usable from iOS.
- Onboarding that runs to a working dashboard: logins, account, factory,
  repo, first goal.
- Update flow with rollback, already in place; verify on a clean machine.
- Release via GitHub Releases, MIT, free.

### P2: Trust

- Security review: deny-list, redaction, token handling, dashboard auth.
- Verification rules protected from the change under review.
- Gate observe mode for new rules before enforcement.
- Evaluation scenarios run before each release.

### P3: Docs and landing

- README as user guide, English docs, screenshots.
- Landing page stating what it does and does not do.
- Skills extracted from the workflow as separate listings.

### P4: Launch

- Public repo, issues only for support.
- No telemetry. Feedback from real users drives the next phase.

### P5: Post-launch

- Multi-account GitHub if users ask.
- Multi-provider adapters only if demand is proven.
- Paid tier only after sales data exists.

## Decisions needed

- Name: keep ai-factory or rename.
- Price: free and open; paid only if validated later.
- Support scope: issues only.
