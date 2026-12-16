# UX Improvement Plan

Reviewed on the live dashboard: overview, inbox, goals, settings.

## P0: comprehension
- Inbox cards: one-sentence plain summary first, decision line, details collapsed. Done locally, pending unit PR.
- Global rules: dedicated section at top of settings, full-width editor. Done locally, pending unit PR.
- Settings labels: Korean label and description for every rule key; toggles and selects instead of raw 1/enforce values.
- Overview cards: goal number and repo chip; render markdown or show first sentence only.

## P1: navigation and state
- Current menu item: underline, background, aria-current.
- Remove floating back/forward/top buttons.
- Inbox empty state: last checked time, auto-refresh note, links to overview and goals. Zero-count filters dimmed.
- Settings: section index or search; save button enabled only when changed; saved timestamp.
- Goals: hide constant columns (priority, factory) or give them meaning; factory filter as chips; completed rows show skipped count.

## P2: polish
- Consistent Korean terms, no mixed English labels.
- Dates with year; repo casing consistent.
- Cost and counts with comparison basis and period.
- Goal form: required marks, priority scale, budget empty meaning, example-fill overwrite warning.
