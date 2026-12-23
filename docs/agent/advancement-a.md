# Phase A notes (web side, 2026-12-11)

## A4 — Authentication for dashboard reads and SSE

`GET /api/*` and `GET /api/stream` now require the operator cookie via `operatorFromRequest()`; without it they return 401. The login page itself stays public. All web responses (JSON, HTML, SSE) carry `X-Frame-Options: DENY`, a `Content-Security-Policy` (`default-src 'self'`, inline script/style allowed for the single-page dashboard, `frame-ancestors 'none'`), and `X-Content-Type-Options: nosniff`. README documents that `tailscale serve` makes the dashboard readable to the whole tailnet and recommends a Tailscale ACL that allows only the owner's devices. Existing dashboard and M5 tests were updated to log in before calling read APIs.

## A5 — Operator roles and operator creation

`checkWriteAuth()` requires the `owner` role for every write, including plan approval, goal registration, rule toggles, and `POST /api/update`. A `viewer` is read-only and gets 403 on any write. New owner-only endpoint `POST /api/operators/:id/token` rotates the operator's token via `setOperatorToken()` and returns the new random token once, so dashboard-created operators can actually log in.

## A6 — Operator token lifecycle

New tokens are stored as a salted scrypt hash (64-byte scrypt output, per-operator 16-byte salt in `operators.token_salt`, set time in `operators.token_set_at`, migration 003) and compared with `timingSafeEqual`; no SHA-256 remains in `app/web/auth.ts`. The operator cookie carries `Max-Age` 30 days, and the server rejects a token 30 days after `token_set_at`. Restarting the dashboard with `FACTORY_OPERATOR_TOKEN` re-seeds the owner token and renews that period. Login is throttled in memory: 5 failures per 15 minutes per login + IP returns 429. `bootstrapOperatorToken()` rejects a `FACTORY_OPERATOR_TOKEN` shorter than 32 characters at startup, and re-seeds an owner whose stored hash has no salt (legacy pre-scrypt hash) so existing installs are not locked out. Deviation: the plan cites `LATEST_SCHEMA_VERSION` in `app/shared/db.ts`, but the constant actually lives in `app/daemon/main.ts:47`; it was bumped 2 → 3 there (single constant, no other daemon change). Migration 003 here holds only the operator columns; the B11 index migration will need 004.

## A7 — CSRF for DELETE and logout

The frontend `api()` helper now attaches the `x-csrf-token` header for DELETE as well as POST/PATCH, so attachment delete and template delete work from the dashboard. `POST /api/auth/logout` now requires a valid CSRF cookie/header pair and returns 403 without it.

## A9 — Attachment path containment (web part)

`getAttachment()` and `deleteAttachment()` in `app/web/api.ts` re-run `safeAttachmentName()` on the DB-supplied name and resolve the path, rejecting anything that does not stay inside the goal's attachments directory. A DB row named `../../etc/passwd` is rejected with 400 on both read and delete and no file outside the directory is touched.

## A12 — Error detail leakage and cookie parsing (web part)

Unhandled web errors now log server-side and return only `{error: 'internal error'}` with status 500, so no filesystem or SQLite path reaches the client. `parseCookies()` wraps `decodeURIComponent` in try/catch and keeps the raw value for a malformed cookie instead of crashing the request.

## A13 — Auth-status display

`getOverview()` and `listAccounts()` return `login_expires_in_days` (calendar-day difference from `login_expires_at`; the schema column is `login_expires_at`, not `credential_expires_at` as the plan names it), and `listOperators()` returns `token_expires_in_days` (token set time + 30 days). The overview, accounts, and ops screens render the expiry with a red `expiry-warn` span under 7 days or when expired; the settings operators table shows the same warning for operator tokens. `docs/agent/m2.md` now documents the display as built.

# Phase A notes (daemon side, 2026-12-11)

- **A1 — SDK tool deny-list.** `sessions.ts` now exports `buildSdkToolGuard(worktree)`, which passes `allowedTools` and a `canUseTool` hook into every `sdk.query()` call from `runSession()` in `main.ts`. The hook consults `DENIED_READ_PATTERNS` from `redact.ts` and rejects any absolute file path outside the session worktree. A fake-SDK test captures the query request and asserts `Read(~/.claude/.credentials.json)`, `Read(/etc/passwd)`, and `Bash(printenv)` are denied while an in-worktree `Read` is allowed.
- **A2 — Known-secret redaction in production.** `startDaemon()` calls `collectDaemonKnownSecrets(process.env)` once and passes the set through `LoopDeps.knownSecrets` into `runSession()`, which forwards it to every `storeRunMessage()` and `mergeToolResultFile()` call. A regression test plants `FACTORY_TEST_TOKEN` and asserts the value is redacted in both a stored message and a merged tool-result file.
- **A3 — verify_cmd allow-list.** Since 2026-12-23 commands that cannot fail are also rejected; see [review-fixes.md](review-fixes.md). `tools.ts` exports `parseVerifyCommand()`, which tokenises the command (quotes honoured, shell metacharacters rejected) and only allows `npm test`, `npm run typecheck`, `pnpm test`/`pnpm test:*`, `pnpm run typecheck`, `node --test`, and read-only `grep`/`ls`/`cat`/`git status|diff|log`. `validatePlanContract()` rejects anything else at plan validation time. `main.ts` replaces `sh -c` with `runVerifyCommand()`, which runs the parsed argv via `execFileSync` with a 120s timeout and an environment scrubbed of `CLAUDE_CODE_OAUTH_TOKEN*` and `GH_TOKEN*`, and logs the exact command and exit code. The pnpm test form is allowed because the existing tools fixture uses `pnpm test:unit -- withdraw`.
- **A8 — Backup exclusions.** `buildRsyncCommand()` now builds `--exclude` flags from `BACKUP_EXCLUSIONS`; the stale `claude-tmp` entry is now the real `/private/tmp/claude-*` path. The dead `buildTranscriptBackupPlan()` builder had no caller and was deleted instead of wired.
- **A9 — Path containment (daemon parts).** `archive.ts` exports `resolveContainedPath()`, which resolves a DB-supplied path against its base directory and returns null on escape. `readArchivedRun()` returns `path_escape` and `purgeTranscripts()` skips the file (and the row) when the path escapes. `ops.ts` `attachmentPath()` re-runs `safeAttachmentName()` on the name, validates the goal id, and asserts the resolved path stays inside the goal directory; a test with `transcript_path: ../secret.txt` proves nothing outside the transcripts directory is read or deleted. Note: `getAttachment()`/`deleteAttachment()` live in `app/web/api.ts` and were not touched; they reject unsafe DB names with 400 before reaching `attachmentPath()`.
- **A10 — Plist XML escaping and branch-C token.** `launchd.ts` exports `escapeXml()` and applies it to every interpolated value in `plistXml()` (label, user, program arguments, environment keys/values, working directory). The daemon calls `loadOAuthTokenFile()` through `collectDaemonKnownSecrets()` whenever `CLAUDE_CODE_OAUTH_TOKEN_FILE` is set (launchd branch C), and the token value joins the known-secrets redaction set. Branch selection is still TBD, so this path is latent until a branch-C install. Token file ownership: the owner writes the token file (for example by saving the output of `claude setup-token`) with mode `0600`, owned by the factory user; the daemon only reads it and refuses any other mode.
- **A11 — Secret-pattern coverage and file permissions.** `redact.ts` adds `sk-proj-`, `sk_live_`/`sk_test_`, and `npm_` token patterns, a contextual 40-hex GitHub classic-token rule (a bare 40-hex string is not redacted, because it is indistinguishable from a git SHA), and a generic JSON `"key": "value"` rule for known secret names; the env-dump threshold drops from 5 to 2 consecutive lines. `openDatabase()` chmods the DB file to `0600`; `backupDatabase()` and `archiveRun()` create directories with mode `0700`; `install.sh` chmods `data/`, `data/transcripts/`, and `backups/` to `0700`; archive files are written to a temp file with mode `0o440` and renamed into place, so they are never world-readable between write and chmod.
- **A12 — Daemon part: `-` branches.** `checkMergeReadyGoals()` in `main.ts` rejects a PR branch starting with `-` (records an event, counts it as unknown) before any `gh` call, and `buildPrViewCommand()` in `git.ts` throws on such a target and now passes `--` before it.

## Session guard enforcement (2026-12-23)

- `allowedTools` approves a tool before `canUseTool` runs, so the deny-list never ran for listed tools. `app/daemon/guard.ts` now applies the same guard as a `PreToolUse` hook with `onFailure: 'block'`, which runs for every call.
- File tools resolve relative paths and symlinks before the worktree check. Bash calls to `git push`, `gh`, `env`, `printenv`, and secret files are denied. The Bash text check is only a first line of defense because a shell command can be rewritten.
- The Bash sandbox is the hard boundary: writes stay in the worktree and the shared `.git` directory (never `hooks` or `config`), credential files and the factory database are unreadable, and the network allows only `registry.npmjs.org`. A session fails instead of running when the sandbox is unavailable. macOS has it built in; Linux needs `bubblewrap` and `socat`.
- Sessions get an allow-listed environment. The operator token, GitHub tokens, and `ANTHROPIC_API_KEY` are not passed.
- Codex, Gemini, and Antigravity sessions do not pass through this hook or sandbox. They rely on their own CLI sandbox options.
