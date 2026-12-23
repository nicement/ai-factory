# Phase C — Design/UX polish (advancement plan, 2026-12-11)

Phase C of `docs/advancement-plan.md`, implemented locally on 2026-12-11, not pushed.
Tests: 188 pass, 0 fail (was 175; 13 new tests in `test/design.test.ts`).
`npm run typecheck` exits 0. Schema version unchanged at 4.
The 8 dashboard screenshots in `docs/screenshots/` were re-captured after the
changes (temp DB, 127.0.0.1:8799, demo data only) and read back; they stay
local-only by the user's decision and must not be pushed.

## C1 — Fix the first-run dead end: operator token

`FACTORY_OPERATOR_TOKEN` is in the README env table with the one-line
`openssl rand -hex 32` instruction; `scripts/install.sh` prints it as a
manual step when the variable is unset; the login form's hint links to the
README instruction. `grep FACTORY_OPERATOR_TOKEN` shows README, install.sh,
server.ts, and `docs/agent/m2.md`.

## C2 — Built-in example goal and 3-step first-use checklist

The templates screen ships the built-in example goal (the README one-line goal
used in M1 verification) and the goal form has a "Fill example" fill button.
README has a 3-step getting-started checklist (set token, start web + daemon,
register the example goal). `scripts/seed-demo.ts` plus `npm run seed:demo`
creates the practice goals shown in the screenshots; it seeds a database given
on the command line, and the demo operator token is generated per run and
printed once, never hardcoded.

## C3 — Explain the approval gate in the UI

The plan-review screen shows the consequence line ("Approving creates the
tasks and starts the goal immediately. Rejecting sends it back to planning.")
above the buttons, Approve is a two-step confirmation ("Really approve?
Press again to confirm"), and the reject-note input is labelled optional. The plan offered
making the note required or labelling it optional; the label was chosen so a
reject without a note stays possible.

## C4 — CSS design tokens

About 10 variables at `:root` in `app/web/public/index.html` (`--bg`,
`--surface`, `--surface-muted`, `--border`, `--border-soft`, `--text`,
`--muted`, `--accent`, `--on-accent`, `--danger`, `--success`, `--warn-bg`,
`--danger-bg`, `--radius`) replace the hard-coded hex literals, and `.muted`
went from `#777` to `#666` (about 5.7:1 contrast).

## C5 — Dark mode

A `prefers-color-scheme: dark` variant reuses the C4 tokens (dark page and
section backgrounds, light text, same accents). No toggle in v1; the OS
setting is respected. Verified in a live browser: dark overview renders
`background rgb(26, 26, 24)` with `color rgb(232, 232, 228)`; light mode is
unchanged.

## C6 — Fix the kanban board

The board collapsed from 10 columns to 6 (Waiting, Planning, Running,
Review, Awaiting approval, Done) via `KANBAN_COLUMNS` in `app/web/kanban.ts`, and the
merge badge is keyed off the goal's own status. The first version still
overflowed at 1280px: `.kanban-col` kept `min-width: 150px`, so 6 columns
measured `scrollWidth 960` against `clientWidth 914` and the sixth column was
cut off mid-way. The fix is `flex: 1 1 0` with `min-width: 0`, so the columns
share the container exactly; measured again at 1280px,
`scrollWidth == clientWidth == 914`, all 6 columns visible, no scrollbar.
A test asserts the column rule has no fixed width that forces overflow.

## C7 — Inbox affordances and empty states

The inbox has a one-line header explaining each kind ("Answering a question
lets the daemon resume · Blocks are batched every 10 minutes · Approved
knowledge goes into later prompts · Plan approval is reviewed directly here,
not batched"), an age legend ("Orange after 30 minutes, red after 2 hours"),
an inline "Review" primary button on `plan_approval` rows, and empty
fallbacks with a next step on the goals list, the inbox, and all five
goal-detail tables.

## C8 — Loading, per-section error, and retry states

A static "Loading…" placeholder sits inside `<main>` in the HTML
itself. The runs/events/attachments fetches show a per-section error with a
retry button instead of wiping the page, the error view has a Retry button,
and SSE re-renders are skipped while an input in `#app` has focus, so typing
is not interrupted by a refresh.

## C9 — Navigation and raw-data formatting

Replaced on 2026-12-23 by the bottom menu in DESIGN.md "Layout". At ≤640px the header nav was a horizontally scrollable row
(`overflow-x: auto`, `flex-wrap: nowrap`); verified live at 640px, the header
measures `scrollWidth == clientWidth == 640` with no page-level horizontal
overflow and all 11 links fit on one row. The inbox link is bold when
attention > 0. `formatBytes` renders human-readable sizes on the ops screen
and attachments (`220 KB`, `0 B / 20.0 GB`). Transcript message bodies that
are a single `{"text": …}` object render as plain text with role labels, and
table timestamps are shortened to `MM-DD HH:MM` with the full value on hover.

## C10 — Accessibility pass

Every input has a `<label>` or `aria-label`, there is a visible
`:focus-visible` outline, `aria-live="polite"` sits on the inbox badge and on
message spans, batch checkboxes are labelled, and `STATUS_LABELS` translates
goal status slugs to Korean in the goals, kanban, and overview tables.
One gap was found during verification: the plan-review screen still showed
raw slugs (a "status proposed · goal status plan_review" line), so
`proposed`, `approved`, `rejected`, and `superseded` were added to
`STATUS_LABELS` and the plan-review line now uses `statusLabel` for both
values ("status Proposed · goal status Plan review"), covered by a test.

## C11 — Verify attention signals in a live browser

Verified live on 2026-12-11 with 4 open items: the tab title read
`(4) AI factory`, the favicon carried the dot (canvas data URL, 682 chars),
the inbox badge showed `4` with the hot style, and the inbox nav link took
the attention state. No change was needed; the result is also recorded in
`docs/agent/m2.md`.

## Bugs found during verification

- A stray opening `<script>` tag in `app/web/public/index.html`, left by the
  Phase B split, made the browser treat `<script src="/app.js">` as script
  text, so `app.js` never loaded and the dashboard stayed on the loading
  placeholder. The stray tag was removed; this was a Phase B regression
  caught by Phase C verification.
- The screenshot driver first waited for `#app` to gain children, which is
  true immediately because the loading placeholder is a `<p>` child. The
  first overview capture therefore showed only the placeholder even though
  the page rendered a moment later. The driver now waits until the
  placeholder paragraph is replaced by real content.

## Known limitations (not fixed here)

- Fixed after Phase C: after a page reload the login form appeared even with a
  valid operator cookie, because `app.js` kept `loggedIn` in memory only.
  `GET /api/auth/status` now reports the cookie session on load and `app.js`
  restores `loggedIn` before the first render, so the form no longer shows
  for a logged-in operator. The demo screenshots still show the login box
  because they were taken without an operator token.
- A few raw slugs remain outside the C10 scope: the inbox "kind" column
  (`plan_approval`, `question`, `block`, `knowledge`) and the decision and
  request status columns in the goal-detail tables. C10 covered the goal,
  kanban, overview, and plan-review status labels. Category: out of scope
  for C10 (cosmetic labels only; the screens work and the values are
  readable). If the owner wants them labelled, it is a new C10 follow-up,
  not a deferred defect.
