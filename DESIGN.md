# AI Factory — Design

Design language for the dashboard. Inspired by the VoltAgent and Sentry
entries in [awesome-design-md](https://github.com/VoltAgent/awesome-design-md):
a near-black developer console with one electric-green accent, hairline
borders instead of shadows, and monospace reserved for code and metrics.
Sentry contributes the violet-tinted hairlines and the pink attention
color. This file is the source of truth; `app/web/public/index.html`
implements it as CSS tokens.

## Principles

- Dark first. The dashboard is an operations console; the default theme
  is dark regardless of OS preference. A light polarity exists for
  `prefers-color-scheme: light` with the same accent roles.
- One accent. Electric green (`#00d992`) carries primary actions, live
  status, and the brand mark. No second brand accent.
- Pink is for attention only: inbox badge, danger, expiry warnings.
  Violet is for links and informational highlights.
- Hairlines, not shadows. Cards and sections are 1px bordered
  rectangles on the canvas. No drop shadows, no gradients.
- Monospace means machine output: code, logs, IDs, metric numbers,
  table headers. UI copy is Inter/system sans.

## Colors (dark, default)

| Token | Value | Role |
| --- | --- | --- |
| `--bg` | `#101010` | Page canvas |
| `--surface` | `#16161a` | Cards, sections |
| `--surface-muted` | `#1e1e24` | Kanban columns, code blocks, inputs |
| `--border` | `#2e2b33` | Hairline borders (violet-tinted) |
| `--border-soft` | `#232228` | Row dividers |
| `--text` | `#f2f2f2` | Primary text |
| `--muted` | `#8b949e` | Secondary text |
| `--accent` | `#00d992` | Primary action, live status |
| `--on-accent` | `#101010` | Text on accent |
| `--danger` | `#fa7faa` | Attention, danger |
| `--success` | `#2fd6a1` | Success, merge-ready |
| `--link` | `#9d8cff` | Links |

Light polarity keeps the same roles on a paper-white canvas with
`#0a7d5c` as the accessible green.

## Typography

- UI: Inter, system-ui, sans-serif. Body 14px, headings tight-tracked.
- Mono: SFMono-Regular, Menlo, Monaco, Consolas, monospace at 13px for
  code and logs; metric numbers in mono at 28px.
- Table headers and section eyebrows: 11px uppercase mono,
  letter-spacing 0.08em, muted.

## Components

- Buttons: 6px radius. Primary is filled green with black text.
  Secondary is transparent with a hairline border. Danger is
  transparent with a pink border and pink text.
- Inputs: `--surface-muted` background, hairline border, 6px radius,
  green focus ring.
- Cards/sections: `--surface` background, hairline border, 8px radius,
  16px padding.
- Badges: full pill. Attention badge is pink; merge badge is green.
- Header: canvas background, hairline bottom border, green square
  brand mark, muted links that brighten on hover; the inbox link turns
  pink and bold when attention is needed.

## Layout

- Home order: what needs the owner, the composer, running goals, finished
  goals, one line of numbers. At most 3 to-do cards and 6 goals; the rest
  is one link away.
- One filled green button per card, for the action most likely wanted.
  Everything else is a hairline button.
- Below 720px: bottom menu with five entries, one column, 44px touch
  targets, 16px inputs (smaller ones make iOS zoom). Tables scroll inside
  their section or turn into lists; the page itself never scrolls sideways.
- Goal progress is a five-part bar: plan, approval, run, review, done.
  Green is finished, the status color is current, pink is stopped.
- Live updates must not lose typed text. Inputs that survive a re-render
  carry `data-draft`; open sections carry `data-keep`.

- Goal detail: status and controls, open requests, then tabs with the
  conversation first. The conversation scrolls in its own box, follows the
  newest line only when already at the end, and keeps the input below it.
- Finder: a modal list opened with `⌘K` or the header magnifier.

## Rules for agents

- Use the CSS tokens; never hard-code colors in components.
- Do not introduce gradients, shadows, or a second brand accent.
- Keep information density high: 14px body, compact tables, one fact
  per row.
- Korean UI copy stays as-is; this file governs look, not language.
