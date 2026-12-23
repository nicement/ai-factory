import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { resolveModel, DEFAULT_MODEL_BY_ROLE, profileModels, isModelProfile, isModelProfileChoice, DEFAULT_MODEL_PROFILE, matchProfile, matchStoredProfile, effectiveModels } from '../app/daemon/models.ts';
import { validateSettingValue, SETTING_REGISTRY } from '../app/shared/settings.ts';
import { runSession } from '../app/daemon/runsession.ts';
import type { QueryHandle, QueryRequest, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { getUsage } from '../app/web/usage.ts';
import type { SessionRole, RunTrigger } from '../app/shared/types.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

test('기본 정책: 역할마다 정해진 모델을 쓴다', () => {
  assert.equal(resolveModel('planner', 'start'), 'sonnet');
  assert.equal(resolveModel('implement', 'start'), 'sonnet');
  assert.equal(resolveModel('fix', 'start'), 'haiku');
  assert.equal(resolveModel('review', 'start'), 'sonnet');
  assert.equal(resolveModel('verify', 'start'), 'haiku');
  assert.deepEqual(DEFAULT_MODEL_BY_ROLE, {
    planner: 'sonnet',
    implement: 'sonnet',
    fix: 'haiku',
    review: 'sonnet',
    verify: 'haiku',
  });
});

test('프로파일마다 다섯 역할의 모델이 정해져 있다', () => {
  assert.deepEqual(profileModels('balanced'), {
    planner: 'sonnet',
    implement: 'sonnet',
    fix: 'haiku',
    review: 'sonnet',
    verify: 'haiku',
  });
  assert.deepEqual(profileModels('quality'), {
    planner: 'opus',
    implement: 'opus',
    fix: 'sonnet',
    review: 'opus',
    verify: 'sonnet',
  });
  assert.deepEqual(profileModels('savings'), {
    planner: 'sonnet',
    implement: 'haiku',
    fix: 'haiku',
    review: 'sonnet',
    verify: 'haiku',
  });
  assert.equal(isModelProfile('balanced'), true);
  assert.equal(isModelProfile('quality'), true);
  assert.equal(isModelProfile('savings'), true);
  assert.equal(isModelProfile('turbo'), false);
  assert.equal(DEFAULT_MODEL_PROFILE, 'balanced');
  assert.deepEqual(DEFAULT_MODEL_BY_ROLE, profileModels('balanced'));
});

test('프로파일 일치는 다섯 값이 프리셋과 정확히 같을 때만 해당 프리셋이다', () => {
  assert.equal(matchProfile(profileModels('balanced')), 'balanced');
  assert.equal(matchProfile(profileModels('quality')), 'quality');
  assert.equal(matchProfile(profileModels('savings')), 'savings');
  assert.equal(matchProfile({ ...profileModels('balanced'), fix: 'opus' }), 'custom');
  assert.equal(matchProfile({ ...profileModels('quality'), verify: 'haiku' }), 'custom');
  assert.equal(matchProfile({ planner: 'haiku', implement: 'haiku', fix: 'haiku', review: 'haiku', verify: 'haiku' }), 'custom');
});

test('저장된 프로파일 일치는 저장된 값이 없으면 balanced, 하나만 바뀌면 custom이다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    assert.equal(matchStoredProfile(db), 'balanced');
    assert.deepEqual(effectiveModels(db), profileModels('balanced'));
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_planner', 'opus')`).run();
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_implement', 'opus')`).run();
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_fix', 'sonnet')`).run();
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_review', 'opus')`).run();
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_verify', 'sonnet')`).run();
    assert.equal(matchStoredProfile(db), 'quality');
    db.prepare(`UPDATE settings SET value = 'haiku' WHERE key = 'model_verify'`).run();
    assert.equal(matchStoredProfile(db), 'custom');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('회고 run은 역할과 무관하게 haiku를 쓴다', () => {
  assert.equal(resolveModel('planner', 'retro'), 'haiku');
  assert.equal(resolveModel('implement', 'retro'), 'haiku');
  assert.equal(resolveModel('review', 'retro'), 'haiku');
});

test('설정 덮어쓰기가 기본 정책과 회고보다 먼저 적용된다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_fix', 'opus')`).run();
    assert.equal(resolveModel('fix', 'start', db), 'opus');
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_planner', 'opus')`).run();
    assert.equal(resolveModel('planner', 'retro', db), 'opus');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('저장된 설정값이 잘못되면 기본값으로 돌아가고 던지지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_fix', 'gpt-5')`).run();
    assert.equal(resolveModel('fix', 'start', db), 'haiku');
    db.prepare(`INSERT INTO settings (key, value) VALUES ('model_verify', '')`).run();
    assert.equal(resolveModel('verify', 'start', db), 'haiku');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('모델 설정은 opus/sonnet/haiku만 받고 나머지는 400 사유로 거부된다', () => {
  for (const key of ['model_planner', 'model_implement', 'model_fix', 'model_review', 'model_verify']) {
    assert.ok(SETTING_REGISTRY.some((d) => d.key === key), key);
    assert.equal(validateSettingValue(key, 'opus').ok, true);
    assert.equal(validateSettingValue(key, 'sonnet').ok, true);
    assert.equal(validateSettingValue(key, 'haiku').ok, true);
    assert.equal(validateSettingValue(key, 'gpt-5').ok, false);
    assert.equal(validateSettingValue(key, '').ok, false);
  }
});

function seedDb(db: DatabaseSync): void {
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
     VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(
    `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'factory 1', 1, 10)`,
  ).run();
  db.prepare(
    `INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'practice/repo', 'main', 'f1')`,
  ).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status)
     VALUES (1, 1, 'README 한 줄 수정', 'README.md 마지막 줄에 한 줄을 추가한다', 1, 'queued')`,
  ).run();
}

function capturingSdk(seen: QueryRequest[]): SdkQueryFactory {
  return {
    query(request: QueryRequest): QueryHandle {
      seen.push(request);
      return {
        async accountInfo() {
          return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
        },
        async *[Symbol.asyncIterator]() {
          yield { type: 'system', subtype: 'init', session_id: 'fake-model-1' };
          yield { type: 'result', subtype: 'success', session_id: 'fake-model-1', is_error: false };
        },
      };
    },
  };
}

test('runSession은 역할별 모델을 SDK에 넘기고 runs.model에 기록한다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const seen: QueryRequest[] = [];
    const deps = {
      sdk: capturingSdk(seen),
      repoRoot: dir,
      workRoot: dir,
      expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    };
    const cases: Array<{ role: SessionRole; trigger: RunTrigger; model: string }> = [
      { role: 'planner', trigger: 'start', model: 'sonnet' },
      { role: 'implement', trigger: 'start', model: 'sonnet' },
      { role: 'fix', trigger: 'resume_fix', model: 'haiku' },
      { role: 'review', trigger: 'start', model: 'sonnet' },
      { role: 'verify', trigger: 'start', model: 'haiku' },
      { role: 'planner', trigger: 'retro', model: 'haiku' },
    ];
    for (const c of cases) {
      const outcome = await runSession(db, deps, {
        goalId: 1,
        taskId: null,
        role: c.role,
        factoryId: 'f1',
        trigger: c.trigger,
        prompt: 'do the work',
      });
      assert.equal(outcome.runId > 0, true);
    }
    assert.deepEqual(seen.map((r) => r.model), cases.map((c) => c.model));
    const recorded = db
      .prepare(`SELECT role, trigger, model FROM runs ORDER BY id`)
      .all() as Array<{ role: string; trigger: string; model: string }>;
    assert.deepEqual(
      recorded.map((r) => [r.role, r.trigger, r.model]),
      cases.map((c) => [c.role, c.trigger, c.model]),
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('계정 확인에 실패해도 결정된 모델은 runs.model에 남는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const sdk: SdkQueryFactory = {
      query(): QueryHandle {
        return {
          async accountInfo() {
            return { email: 'someone-else@example.com', organization: 'Other Org', subscriptionType: 'Claude Max' };
          },
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'fake-model-2' };
          },
        };
      },
    };
    const deps = {
      sdk,
      repoRoot: dir,
      workRoot: dir,
      expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    };
    const outcome = await runSession(db, deps, {
      goalId: 1,
      taskId: null,
      role: 'fix',
      factoryId: 'f1',
      trigger: 'resume_fix',
      prompt: 'do the work',
    });
    assert.equal(outcome.accountOk, false);
    const row = db.prepare(`SELECT model FROM runs WHERE id = ?`).get(outcome.runId) as { model: string };
    assert.equal(row.model, 'haiku');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('사용량 API는 모델별로 비용을 나눠 보여주고 오래된 run은 default로 묶는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const insert = db.prepare(
      `INSERT INTO runs (goal_id, role, factory_id, claude_account_id, trigger, model, cost_usd, input_tokens, output_tokens, started_at)
       VALUES (1, ?, 'f1', 1, 'start', ?, ?, ?, ?, datetime('now'))`,
    );
    insert.run('implement', 'sonnet', 1.5, 100, 50);
    insert.run('fix', 'haiku', 0.25, 40, 10);
    insert.run('fix', null, 0.5, 20, 5);
    const usage = getUsage(db, {});
    assert.equal(usage.status, 200);
    const byModel = (usage.body as Record<string, unknown>)['by_model'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      byModel.map((r) => [r['model'], r['runs'], r['cost_usd']]),
      [
        ['default', 1, 0.5],
        ['haiku', 1, 0.25],
        ['sonnet', 1, 1.5],
      ],
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed 스크립트는 프로파일을 쓰고 이미 정한 값은 덮지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-seed-'));
  try {
    const dbPath = path.join(dir, 'test.db');
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const runSeed = (profile: string) =>
      execFileSync(process.execPath, ['scripts/seed-models.ts', profile, dbPath], {
        cwd: repoRoot,
        encoding: 'utf-8',
      });
    const out = runSeed('quality');
    assert.match(out, /model_planner = opus/);
    assert.match(out, /model profile quality applied/);
    const db = openDatabase(dbPath);
    try {
      const value = (key: string) =>
        (db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string }).value;
      assert.equal(value('model_planner'), 'opus');
      assert.equal(value('model_implement'), 'opus');
      assert.equal(value('model_fix'), 'sonnet');
      assert.equal(value('model_review'), 'opus');
      assert.equal(value('model_verify'), 'sonnet');
      assert.equal(resolveModel('fix', 'start', db), 'sonnet');
    } finally {
      db.close();
    }
    const db2 = openDatabase(dbPath);
    try {
      db2.prepare(`UPDATE settings SET value = 'haiku' WHERE key = 'model_fix'`).run();
      db2.prepare(`DELETE FROM settings WHERE key = 'model_implement'`).run();
    } finally {
      db2.close();
    }
    const out2 = runSeed('savings');
    assert.match(out2, /skip model_fix: already set to haiku/);
    assert.match(out2, /skip model_planner: already set to opus/);
    assert.match(out2, /set model_implement = haiku/);
    const db3 = openDatabase(dbPath);
    try {
      const value = (key: string) =>
        (db3.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string }).value;
      assert.equal(value('model_fix'), 'haiku');
      assert.equal(value('model_planner'), 'opus');
      assert.equal(value('model_implement'), 'haiku');
    } finally {
      db3.close();
    }
    const bad = spawnSync(process.execPath, ['scripts/seed-models.ts', 'turbo', dbPath], {
      cwd: repoRoot,
      encoding: 'utf-8',
    });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Usage: node scripts\/seed-models\.ts/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed 스크립트: 역할별 플래그가 프로파일보다 먼저 적용되고 custom 단독은 balanced다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-seed-'));
  try {
    const dbPath = path.join(dir, 'test.db');
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const runSeed = (args: string[]) =>
      execFileSync(process.execPath, ['scripts/seed-models.ts', ...args, dbPath], {
        cwd: repoRoot,
        encoding: 'utf-8',
      });
    const readSettings = (): Record<string, string> => {
      const db = openDatabase(dbPath);
      try {
        const out: Record<string, string> = {};
        for (const row of db.prepare(`SELECT key, value FROM settings`).all() as Array<{ key: string; value: string }>) {
          out[row.key] = row.value;
        }
        return out;
      } finally {
        db.close();
      }
    };
    runSeed(['--profile=quality', '--model-fix=opus']);
    const afterQuality = readSettings();
    assert.equal(afterQuality['model_planner'], 'opus');
    assert.equal(afterQuality['model_fix'], 'opus');
    assert.equal(afterQuality['model_verify'], 'sonnet');
    const badModel = spawnSync(process.execPath, ['scripts/seed-models.ts', '--profile=balanced', '--model-review=gpt-5', dbPath], {
      cwd: repoRoot,
      encoding: 'utf-8',
    });
    assert.equal(badModel.status, 1);
    assert.match(badModel.stderr, /Invalid model for review: gpt-5/);
    const badProfile = spawnSync(process.execPath, ['scripts/seed-models.ts', '--profile=turbo', dbPath], {
      cwd: repoRoot,
      encoding: 'utf-8',
    });
    assert.equal(badProfile.status, 1);
    assert.match(badProfile.stderr, /Unknown model profile: turbo/);
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-models-seed-'));
    try {
      const dbPath2 = path.join(dir2, 'test.db');
      execFileSync(process.execPath, ['scripts/seed-models.ts', '--profile=custom', dbPath2], {
        cwd: repoRoot,
        encoding: 'utf-8',
      });
      const db = openDatabase(dbPath2);
      try {
        assert.equal((db.prepare(`SELECT value FROM settings WHERE key = 'model_planner'`).get() as { value: string }).value, 'sonnet');
        assert.equal((db.prepare(`SELECT value FROM settings WHERE key = 'model_implement'`).get() as { value: string }).value, 'sonnet');
        assert.equal((db.prepare(`SELECT value FROM settings WHERE key = 'model_fix'`).get() as { value: string }).value, 'haiku');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.sh 도움말에 --model-profile이 있고 알 수 없는 프로파일은 거부된다', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const help = execFileSync('bash', ['scripts/install.sh', '--help'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  assert.match(help, /--model-profile=balanced\|quality\|savings\|custom/);
  assert.match(help, /balanced/);
  assert.match(help, /quality/);
  assert.match(help, /savings/);
  assert.match(help, /custom/);
  const bad = spawnSync('bash', ['scripts/install.sh', '--model-profile=turbo'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /Unknown model profile: turbo/);
});

test('install.sh --dry-run --model-profile=custom은 역할별 플래그를 그대로 보여준다', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-fakebin-'));
  try {
    fs.writeFileSync(path.join(fakeBin, 'uname'), '#!/bin/sh\necho Darwin\n');
    fs.chmodSync(path.join(fakeBin, 'uname'), 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env['PATH']}` };
    const out = execFileSync('bash', ['scripts/install.sh', '--dry-run', '--model-profile=custom'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      env,
    });
    assert.match(out, /Model profile: custom/);
    assert.match(out, /seed-models\.ts --profile=custom --model-planner=sonnet --model-implement=sonnet --model-fix=haiku --model-review=sonnet --model-verify=haiku/);
  } finally {
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }
});
