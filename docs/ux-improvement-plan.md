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

## 2026-12-23: home and phone

Goal: hand over work, get called only when needed, answer at once, and check
the result, on a phone as well as on a desktop.

Done:

- Home starts with what needs the owner, and cards are handled in place.
- One-box composer with a derived title, the last used repo, and GitHub issues.
- Phone layout with a bottom menu, single-stage kanban, and home screen icon.
- Typed text and open sections survive live updates; live updates start right
  after login.
- Version and GitHub account checks run in the background, so the home screen
  no longer waits for `git fetch`.

- A goal opens on one conversation that joins agent messages, the owner's
  messages, and live steps. Requests for that goal are handled above it.
- The daemon wakes within a second of an owner action instead of waiting for
  the poll interval, and answers messages while other goals run. A message to
  a goal that is mid-step waits for that step, so two sessions never share one
  master session.
- `⌘K` finder and single-key shortcuts.
- Web push per device. The owner changed the earlier "no external
  notifications" decision (chapter 11.2a) on 2026-12-23. Slack, ntfy, and
  email stay out.
- Comments on a diff are sent; before, the request body was malformed and
  every one failed.

Not verified:

- Web push on a real iPhone or Android phone. Category: blocked on real
  hardware. Encryption matches the RFC 8291 example, and showing a
  notification was checked in Chrome.
