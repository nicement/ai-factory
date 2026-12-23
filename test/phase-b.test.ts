import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, applyMigration, withTransaction, parseJson, getSchemaVersion, migrationPath, applyPendingMigrations } from '../app/shared/db.ts';
import { validateSettingValue, SETTING_REGISTRY } from '../app/shared/settings.ts';
import {
  runLoop,
  runSession,
  applyPendingControls,
  applyPendingFactoryControls,
  approvePlan,
  dispatchQueuedGoals,
  startDaemon,
  resolvePollMs,
  LATEST_SCHEMA_VERSION,
} from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { flattenSdkModelUsage, normalizeSdkMessage, createSdkQueryFactory } from '../app/daemon/sdk.ts';
import { patchSettings } from '../app/web/api.ts';

const MIGRATION1 = fs.readFileSync(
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

function applyAll(db: ReturnType<typeof openDatabase>): void {
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
}

function seedBase(db: ReturnType<typeof openDatabase>): void {
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
     VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'factory 1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main')`).run();
}

function fakeHandle(messages: unknown[]): QueryHandle {
  return {
    async accountInfo() {
      return { email: 'owner@example.com', organization: 'Owner Org' };
    },
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message;
    },
  };
}

function makeDeps(sdk: SdkQueryFactory): LoopDeps {
  return {
    sdk,
    repoRoot: '/tmp',
    workRoot: '/tmp',
    expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    approvePlan: () => true,
    executeGit: () => {},
    verify: () => true,
  };
}

test('B2: startDaemon runs the loop maxLoops times with pollMs and returns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b2-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = openDatabase(dbPath);
  applyAll(db);
  seedBase(db);
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status)
     VALUES (1, 1, 't', 'b', 1, 'queued')`,
  ).run();
  db.close();
  const sdk: SdkQueryFactory = {
    query() {
      return fakeHandle([
        { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-b2' },
      ]);
    },
  };
  const deps = makeDeps(sdk);
  const started = Date.now();
  await startDaemon({ dbPath }, deps, { pollMs: 1, maxLoops: 2 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10000);
  const check = openDatabase(dbPath);
  try {
    const loops = check
      .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'dispatch'`)
      .get() as { c: number };
    assert.ok(loops.c >= 1);
  } finally {
    check.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B2: resolvePollMs prefers override, then settings, then env, then default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b2-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    assert.equal(resolvePollMs(db, {}, 5000), 5000);
    db.prepare(`INSERT INTO settings (key, value) VALUES ('daemon_poll_ms', '45000')`).run();
    assert.equal(resolvePollMs(db, {}, undefined), 45000);
    assert.equal(resolvePollMs(db, { FACTORY_DAEMON_POLL_MS: '60000' }, undefined), 45000);
    db.prepare(`DELETE FROM settings WHERE key = 'daemon_poll_ms'`).run();
    assert.equal(resolvePollMs(db, { FACTORY_DAEMON_POLL_MS: '60000' }, undefined), 60000);
    assert.equal(resolvePollMs(db, {}, undefined), 30000);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B3: SDK query throwing finishes the run with an error event and does not abort the loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b3-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, 't', 'b', 1, 'queued'), (2, 1, 't2', 'b', 1, 'queued')`,
    ).run();
    const sdk: SdkQueryFactory = {
      query(request) {
        if (request.prompt.includes('goal 1')) throw new Error('sdk exploded');
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-ok' },
          { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-ok' },
        ]);
      },
    };
    const deps = makeDeps(sdk);
    const outcome = await runSession(db, deps, {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
      prompt: 'Plan goal 1',
    });
    assert.equal(outcome.error, 'sdk exploded');
    assert.ok(outcome.runId > 0);
    const run = db.prepare(`SELECT ended_at FROM runs WHERE id = ?`).get(outcome.runId) as {
      ended_at: string | null;
    };
    assert.ok(run.ended_at !== null);
    const err = db
      .prepare(`SELECT message FROM events WHERE kind = 'error' AND run_id = ?`)
      .get(outcome.runId) as { message: string };
    assert.match(err.message, /sdk session failed: sdk exploded/);
    const summary = await runLoop(db, deps);
    assert.equal(summary.failed, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B3: runSession treats result is_error as a session failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b3-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, 't', 'b', 1, 'queued')`,
    ).run();
    const sdk: SdkQueryFactory = {
      query() {
        return fakeHandle([
          { type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.02, session_id: 'fake-err' },
        ]);
      },
    };
    const outcome = await runSession(db, makeDeps(sdk), {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
      prompt: 'Plan goal 1',
    });
    assert.match(outcome.error ?? '', /is_error/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B3/B6: withTransaction rolls back on throw, parseJson reports errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b3-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    assert.throws(() =>
      withTransaction(db, () => {
        db.prepare(`INSERT INTO goals (repo_id, title, body, created_by) VALUES (1, 'x', 'b', 1)`).run();
        throw new Error('boom');
      }),
    );
    const count = db.prepare(`SELECT COUNT(*) AS c FROM goals`).get() as { c: number };
    assert.equal(count.c, 0);
    const ok = withTransaction(db, () => {
      db.prepare(`INSERT INTO goals (repo_id, title, body, created_by) VALUES (1, 'x', 'b', 1)`).run();
      return 42;
    });
    assert.equal(ok, 42);
    const parsed = parseJson<{ a: number }>('{"a": 1}');
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.value.a, 1);
    const bad = parseJson('not json');
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.ok(bad.error.length > 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B6: getSchemaVersion returns 0 only for a missing table and rethrows other errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b6-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    assert.equal(getSchemaVersion(db), 0);
    db.exec('CREATE TABLE schema_migrations (id INTEGER)');
    assert.throws(() => getSchemaVersion(db), /no such column: version/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B6: approvePlan rejects a plan body that is not valid JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b6-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, 't', 'b', 1, 'plan_review')`,
    ).run();
    const runRow = db
      .prepare(`INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (1, 'planner', 'f1', 'start')`)
      .run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{bad json', ?, 'proposed')`,
    ).run(Number(runRow.lastInsertRowid));
    const result = approvePlan(db, 1, 1);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? '', /not valid JSON/);
    const plan = db.prepare(`SELECT status FROM plans WHERE id = 1`).get() as { status: string };
    assert.equal(plan.status, 'proposed');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B5: retry control resets failed tasks and resumes the goal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b5-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, 't', 'b', 1, 'failed')`,
    ).run();
    const runRow = db
      .prepare(`INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (1, 'planner', 'f1', 'start')`)
      .run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', ?, 'approved')`,
    ).run(Number(runRow.lastInsertRowid));
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, attempts)
       VALUES (1, 1, 't1', 'implement', 't1', '{}', '[]', 'failed', 2)`,
    ).run();
    db.prepare(`INSERT INTO controls (goal_id, action, requested_by) VALUES (1, 'retry', 1)`).run();
    const result = applyPendingControls(db, 1);
    assert.deepEqual(result, { paused: false, cancelled: false });
    const goal = db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string };
    assert.equal(goal.status, 'running');
    const task = db.prepare(`SELECT status, attempts FROM tasks WHERE goal_id = 1`).get() as {
      status: string;
      attempts: number;
    };
    assert.equal(task.status, 'todo');
    assert.equal(task.attempts, 0);
    const control = db.prepare(`SELECT result FROM controls WHERE goal_id = 1`).get() as {
      result: string;
    };
    assert.equal(control.result, 'retried');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B5: retry on a non-failed goal is ignored and does not touch tasks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b5-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, 't', 'b', 1, 'running')`,
    ).run();
    const runRow = db
      .prepare(`INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (1, 'planner', 'f1', 'start')`)
      .run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', ?, 'approved')`,
    ).run(Number(runRow.lastInsertRowid));
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, attempts)
       VALUES (1, 1, 't1', 'implement', 't1', '{}', '[]', 'failed', 2)`,
    ).run();
    db.prepare(`INSERT INTO controls (goal_id, action, requested_by) VALUES (1, 'retry', 1)`).run();
    applyPendingControls(db, 1);
    const goal = db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string };
    assert.equal(goal.status, 'running');
    const task = db.prepare(`SELECT status FROM tasks WHERE goal_id = 1`).get() as { status: string };
    assert.equal(task.status, 'failed');
    const control = db.prepare(`SELECT result FROM controls WHERE goal_id = 1`).get() as {
      result: string;
    };
    assert.equal(control.result, 'ignored: cannot retry');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B5: factory pause skips dispatch, stop cancels active goals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b5-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id)
       VALUES (1, 1, 't', 'b', 1, 'running', 'f1'), (2, 1, 't2', 'b', 1, 'queued', NULL)`,
    ).run();
    db.prepare(`INSERT INTO controls (factory_id, action, requested_by) VALUES ('f1', 'pause', 1)`).run();
    assert.deepEqual(applyPendingFactoryControls(db), { applied: 1 });
    const factory = db.prepare(`SELECT status FROM factories WHERE id = 'f1'`).get() as {
      status: string;
    };
    assert.equal(factory.status, 'paused');
    const dispatch = dispatchQueuedGoals(db);
    assert.equal(dispatch.dispatched, 0);
    const queued = db.prepare(`SELECT status FROM goals WHERE id = 2`).get() as { status: string };
    assert.equal(queued.status, 'queued');
    db.prepare(`INSERT INTO controls (factory_id, action, requested_by) VALUES ('f1', 'stop', 1)`).run();
    assert.deepEqual(applyPendingFactoryControls(db), { applied: 1 });
    const running = db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string };
    assert.equal(running.status, 'cancelled');
    db.prepare(`INSERT INTO controls (factory_id, action, requested_by) VALUES ('f1', 'resume', 1)`).run();
    assert.deepEqual(applyPendingFactoryControls(db), { applied: 1 });
    const resumed = db.prepare(`SELECT status FROM factories WHERE id = 'f1'`).get() as {
      status: string;
    };
    assert.equal(resumed.status, 'idle');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B7: patchSettings rejects unknown keys and out-of-range values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b7-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    const unknown = patchSettings(db, { settings: { nope_key: '1' } }, 1);
    assert.equal(unknown.status, 400);
    const range = patchSettings(db, { settings: { transcript_quota_gb: '0' } }, 1);
    assert.equal(range.status, 400);
    const notNumber = patchSettings(db, { settings: { block_batch_minutes: 'soon' } }, 1);
    assert.equal(notNumber.status, 400);
    const badBool = patchSettings(db, { settings: { factory2_enabled: 'yes' } }, 1);
    assert.equal(badBool.status, 400);
    const ok = patchSettings(db, { settings: { transcript_quota_gb: '25', factory2_enabled: '1' } }, 1);
    assert.equal(ok.status, 200);
    const rows = db.prepare(`SELECT key, value FROM settings ORDER BY key`).all() as Array<{
      key: string;
      value: string;
    }>;
    assert.deepEqual(
      rows.map((r) => ({ key: r.key, value: r.value })),
      [
        { key: 'factory2_enabled', value: '1' },
        { key: 'transcript_quota_gb', value: '25' },
      ],
    );
    const check = validateSettingValue('daemon_poll_ms', '1000');
    assert.equal(check.ok, false);
    assert.equal(validateSettingValue('daemon_poll_ms', '30000').ok, true);
    assert.ok(SETTING_REGISTRY.some((d) => d.key === 'daemon_poll_ms'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B9: adapter flattens per-model usage and passes result messages through', () => {
  const flattened = flattenSdkModelUsage({
    'claude-sonnet-4-6': {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 10,
      webSearchRequests: 0,
      costUSD: 0.03,
      contextWindow: 200000,
      maxOutputTokens: 8192,
    },
    'claude-haiku-4-5': {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0.001,
      contextWindow: 200000,
      maxOutputTokens: 8192,
    },
  });
  assert.equal(flattened.costUSD, 0.031);
  assert.equal(flattened.inputTokens, 110);
  assert.equal(flattened.outputTokens, 25);
  assert.equal(flattened.cacheReadTokens, 50);
  assert.equal(flattened.cacheWriteTokens, 10);
  const normalized = normalizeSdkMessage({
    type: 'result',
    subtype: 'success',
    total_cost_usd: 0.031,
    session_id: 's1',
    modelUsage: {
      'claude-sonnet-4-6': {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 50,
        cacheCreationInputTokens: 10,
        webSearchRequests: 0,
        costUSD: 0.03,
        contextWindow: 200000,
        maxOutputTokens: 8192,
      },
    },
  } as unknown as Parameters<typeof normalizeSdkMessage>[0]);
  const record = normalized as Record<string, unknown>;
  assert.equal(record['total_cost_usd'], 0.031);
  const usage = record['modelUsage'] as { costUSD: number; inputTokens: number };
  assert.equal(usage.costUSD, 0.03);
  assert.equal(usage.inputTokens, 100);
  assert.equal('model_usage_since_last_result' in record, false);
});

test('B9: createSdkQueryFactory builds without network', () => {
  const factory = createSdkQueryFactory();
  assert.equal(typeof factory.query, 'function');
});

test('B11: 004 applies cleanly on a v3 database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b11-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyMigration(db, 1, MIGRATION1);
    applyMigration(db, 2, MIGRATION2);
    applyMigration(db, 3, MIGRATION3);
    assert.equal(getSchemaVersion(db), 3);
    applyMigration(db, 4, MIGRATION4);
    assert.equal(getSchemaVersion(db), 4);
    const indexes = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('plans_goal', 'tasks_plan', 'runs_factory_started', 'artifacts_goal_kind', 'knowledge_status', 'events_kind_ts')`)
      .all() as Array<{ name: string }>;
    const names = indexes.map((i) => i.name);
    for (const expected of ['plans_goal', 'tasks_plan', 'runs_factory_started', 'artifacts_goal_kind', 'knowledge_status', 'events_kind_ts']) {
      assert.ok(names.includes(expected), `missing index ${expected}`);
    }
    const views = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name`)
      .all() as Array<{ name: string }>;
    assert.deepEqual(views.map((v) => v.name), ['v_account_usage']);
    seedBase(db);
    db.prepare(`INSERT INTO controls (factory_id, action, requested_by) VALUES ('f1', 'stop', 1)`).run();
    const control = db.prepare(`SELECT action FROM controls WHERE factory_id = 'f1'`).get() as {
      action: string;
    };
    assert.equal(control.action, 'stop');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B11: migrationPath pads versions and applyPendingMigrations reaches the latest version', () => {
  assert.ok(migrationPath(1).endsWith('001_init.sql'));
  assert.ok(migrationPath(10).endsWith('010_init.sql'));
  assert.ok(migrationPath(100).endsWith('100_init.sql'));
  assert.equal(LATEST_SCHEMA_VERSION, fs.readdirSync(new URL('../app/shared/schema/migrations/', import.meta.url)).length);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-b11-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    const version = applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    assert.equal(version, LATEST_SCHEMA_VERSION);
    assert.equal(getSchemaVersion(db), LATEST_SCHEMA_VERSION);
    assert.equal(applyPendingMigrations(db, LATEST_SCHEMA_VERSION), LATEST_SCHEMA_VERSION);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('approvePlan cancels unfinished tasks from older plans', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-replan-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyAll(db);
    seedBase(db);
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, '기능 추가', '기능을 추가한다', 1, 'plan_review')`,
    ).run();
    const runRow = db
      .prepare(`INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (1, 'planner', 'f1', 'start')`)
      .run();
    const runId = Number(runRow.lastInsertRowid);
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 'old', '{}', ?, 'approved')`,
    ).run(runId);
    const draft = {
      deliverable: 'code',
      summary: '기능을 추가한다',
      decisions: [],
      tasks: [
        {
          key: 'impl',
          kind: 'implement',
          title: '기능 구현',
          depends_on: [],
          contract: {
            spec: '기능을 구현한다',
            acceptance: '기능이 동작한다',
            scope_in: ['src'],
            scope_out: ['다른 기능'],
            owned_paths: ['src/feature.ts'],
            defaults: ['기존 동작 유지'],
            verify_cmd: 'npm test',
            topics: ['feature'],
          },
        },
      ],
    };
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (2, 1, 2, 'new', ?, ?, 'proposed')`,
    ).run(JSON.stringify(draft), runId);
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
       VALUES (1, 1, 'impl', 'implement', 'old todo', '{}', '[]', 'todo'),
              (1, 1, 'done-task', 'implement', 'old done', '{}', '[]', 'done')`,
    ).run();
    const result = approvePlan(db, 2, 1);
    assert.equal(result.ok, true, result.reason);
    const rows = db
      .prepare(`SELECT plan_id, key, status FROM tasks WHERE goal_id = 1 ORDER BY id`)
      .all() as Array<{ plan_id: number; key: string; status: string }>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { plan_id: 1, key: 'impl', status: 'cancelled' },
      { plan_id: 1, key: 'done-task', status: 'done' },
      { plan_id: 2, key: 'impl', status: 'todo' },
    ]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
