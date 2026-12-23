# Review fixes (2026-12-23)

Behavior changed after the full code review. Each section states the current rule.

## Report goal detection

`goalRequiresReportDeliverable()` in `app/daemon/tools.ts` forces a report in this order:

1. The text forbids a PR or code changes ("PR 만들지 마", "코드는 수정하지 마"): always a report.
2. The text asks to build or fix a feature, screen, button, page, API, or bug: never forced to a report, even when it contains "보고서".
3. The request itself ends in writing a report or plan ("보고서를 작성해줘", "분석만 해줘"): a report.

Anything else is left to the planner's `deliverable`, which the owner sees before approval.
