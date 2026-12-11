# Per-role model selection

## Profiles

The owner picks one profile at install time. The profile writes the five
`model_*` settings; per-role overrides in settings always win over the
profile. When nothing is stored, the built-in balanced defaults apply.

| Profile | planner | implement | fix | review | verify | retro |
|---------|---------|-----------|-----|--------|--------|-------|
| balanced (recommended, default) | sonnet | sonnet | haiku | sonnet | haiku | haiku |
| quality | opus | opus | sonnet | opus | sonnet | haiku |
| savings | sonnet | haiku | haiku | sonnet | haiku | haiku |
| custom | chosen per role | chosen per role | chosen per role | chosen per role | chosen per role | haiku |

There is no separate "custom profile" object to store: the five
`model_*` settings ARE the profile. The dashboard settings screen shows
the current profile name, computed from the five effective values:
`balanced`, `quality`, or `savings` when they exactly match that preset,
otherwise `custom`. Retro is always haiku and is not part of any profile
choice — it is not exposed as a setting.

Trade-offs:

- **balanced**: plan and implementation quality first, cheap models only
  where the scope is narrow (fix, verify) or the output is a summary
  (retro). This is the default when the owner skips the choice.
- **quality**: strongest models for planning, implementation, and review.
  Costs the most. Pick it when correctness matters more than the bill.
- **savings**: implementation runs on haiku, which saves the most
  because implementation is the largest share of tokens — but it risks
  implementation quality, and a weak implementation can cost more in
  fix rounds than it saves. Review stays on sonnet in every profile:
  the review gate must never be downgraded silently.

The model is an alias (`opus`, `sonnet`, `haiku`); the SDK resolves the
current model in that family, so no model ID is pinned in code.

## Default policy (balanced)

| Role | Default | Why |
|------|---------|-----|
| planner | sonnet | Plan quality decides everything downstream. A bad plan wastes far more tokens in implementation than the model saves. |
| implement | sonnet | Implementation quality is the product. |
| fix | haiku | Fix scope is narrow and specified by review findings. |
| review | sonnet | Review is the quality gate ("do not trust done"). A cheap review passes bad work, which costs more than it saves. |
| verify | haiku | The verify role mostly runs `verify_cmd` deterministically and reports. |
| retro (any role) | haiku | Retrospectives summarize lessons; they do not need a strong model. |

## How it works

- `app/daemon/models.ts` holds the alias list, the default policy, and
  `resolveModel(role, trigger, db)`.
- Precedence: per-role settings override first, then the retro trigger
  override, then the role default. An unknown or invalid value never
  throws; it falls back to the next level.
- `runSession` resolves the model before `insertRun`, records it in
  `runs.model`, and passes it to `deps.sdk.query()` as `model`. The model
  is recorded even when the run later fails or the account check fails,
  because it is decided before the query starts.
- `app/daemon/sdk.ts` passes `model` into the Agent SDK options only
  when it is set. No `model` in the request means the SDK default.
- No migration was needed: `runs.model` already existed and was always
  NULL before this change.

## Overrides

Settings keys, one per role, with the balanced defaults:

- `model_planner` (sonnet), `model_implement` (sonnet),
  `model_fix` (haiku), `model_review` (sonnet), `model_verify` (haiku)
- Allowed values are `opus`, `sonnet`, `haiku` only. The settings
  registry (`app/shared/settings.ts`) has a `string` type with an
  allowed-values list, and `patchSettings` rejects anything else with
  400. A value stored before validation (or written directly to the DB)
  falls back to the role default at resolve time.
- Change them in the dashboard settings screen (`#/settings`, "모델
  프로파일" section at the top): pick a preset to apply all five keys
  at once, or change one role's select to edit that role only. The
  five `model_*` keys no longer appear in the generic settings table —
  the profile section is the only editor for them. A single role
  change makes the displayed profile `custom` until the five values
  match a preset again. Or use `PATCH /api/settings`
  (`{ "settings": { "model_fix": "opus" } }`).
- A per-role setting always wins over the chosen profile: the profile
  only writes the five keys once, at install time, and never overwrites
  a value the owner already set.

## Choosing a profile at install time

- Interactive install: `scripts/install.sh` asks which profile to use
  (1 balanced, 2 quality, 3 savings, 4 custom; Enter defaults to
  balanced). Choosing custom prompts once per role — `Model for planner
  [sonnet]:` and so on, showing the balanced default for that role.
  Only `opus`, `sonnet`, or `haiku` is accepted; an invalid answer
  re-asks instead of failing. An empty answer keeps the shown default.
- Non-interactive: `bash scripts/install.sh --model-profile=quality`
  (or `savings`, `balanced`, or `custom`). With `custom`, add per-role
  flags: `--model-planner=opus --model-review=opus ...`. An unknown
  profile or model value stops the installer with a usage error.
  Per-role flags without `--model-profile` imply `custom`.
- Skipping the choice (no TTY and no flag) writes nothing; the
  built-in balanced defaults apply.
- The installer applies the choice with `scripts/seed-models.ts`,
  which opens (or creates) the factory DB, applies pending migrations,
  and writes the five `model_*` settings for the profile — skipping any
  key the owner already set. Run it by hand any time from the repo
  directory:
  `node scripts/seed-models.ts <balanced|quality|savings|custom>`
  or with flags:
  `node scripts/seed-models.ts --profile=quality --model-fix=opus`
  (or `npm run seed:models -- ...`). An explicit per-role flag always
  wins over the `--profile` value, and `--profile=custom` with no
  per-role flags writes the balanced defaults. It is idempotent:
  re-running it never overwrites an owner-set value. An invalid
  per-role value fails with a clear error instead of a silent fallback.
- If the DB cannot be created at install time, the install does not
  fail: the installer prints the exact seed command and lists it as a
  remaining manual step, like the login steps.

## Choosing a profile in the dashboard

The settings screen (`#/settings`) has a "모델 프로파일" section above
the generic settings table:

- Four profile choices (balanced / quality / savings / custom) as radio
  buttons, with the current profile marked and one line per preset
  stating its trade-off. Clicking balanced, quality, or savings applies
  all five `model_*` values for that preset in a single `PATCH
  /api/settings` call, then re-renders so the profile display and the
  five role selects update together. Clicking custom changes nothing;
  it means "edit the roles below" — the profile stays the preset it
  was until one role is changed.
- Five per-role selects (계획 planner, 구현 implement, 수정 fix, 검토
  review, 검증 verify), each with exactly `opus`, `sonnet`, `haiku`.
  Changing one role patches that one `model_*` key; the displayed
  profile is re-read from `GET /api/settings`, so it becomes `custom`
  unless the five values happen to match a preset.
- The preset values come from `GET /api/settings` (`model_presets`),
  not from a copy in the frontend, so the UI can never drift from the
  server policy. A failed save (for example a viewer, who gets 403)
  shows the error in the section without wiping the page.
- The five `model_*` rows are removed from the generic settings table:
  the profile section is the only editor for them. All other settings
  keep the existing generic editor unchanged.

## Verifying the savings

- Usage screen (`#/usage`): a "by model" table groups runs and cost by
  model, next to the existing per-role table. Old runs with no recorded
  model are grouped under `default`.
- Run detail (`#/runs/<id>`): the header line shows the model used for
  that run (`모델 sonnet`, or `기본값` when nothing was recorded).
- `GET /api/usage` returns `by_model` with the same grouping.
- Savings are visible as cost moving from `sonnet` rows to `haiku`
  rows for fix, verify, and retro runs, while planner, implement, and
  review stay on sonnet.

## Verification

- `test/models.test.ts`: policy defaults, profile maps (balanced,
  quality, savings), profile matching (`matchProfile` /
  `matchStoredProfile`: exact preset match, otherwise `custom`),
  retro override, settings override precedence, invalid stored value
  fallback, invalid setting rejection, fake-SDK loop test asserting
  `query()` receives the expected model per role and `runs.model` is
  recorded, account-check failure still records the model, usage API
  grouping by model, seed script writes a profile and never overwrites
  an owner-set value, seed per-role flags win over `--profile`,
  `--profile=custom` with no flags writes balanced, invalid seed
  values fail with a clear error, install.sh documents
  `--model-profile` in `--help` and rejects an unknown profile.
  The interactive per-role prompt loop in install.sh is not covered
  by an automated test (no TTY harness exists for install.sh); it was
  verified by reading the script and by dry-run checks.
- `test/dashboard.test.ts`: PATCH settings accepts `opus` and rejects
  `gpt-5` with 400; `GET /api/settings` shows registry defaults for
  keys that were never stored, marks them as defaults with
  `stored_keys`, and reports the current `model_profile`.
