import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { insertRun, finishRun, computeRunCost } from '../app/daemon/sessions.ts';
import {
  resumeInterrupted,
  probeLimitedGoals,
  setGoalStatus,
  drainBlocks,
  getGoal,
} from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

function fakeHandle(prompt: string): QueryHandle {
  return {
    async accountInfo() {
      return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
    },
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'fake-1' };
      if (prompt.startsWith('막힌 작업 묶음 처리')) {
        yield {
          type: 'tool_use',
          tool_name: 'record_assumption',
          input: { topic: 'public_api', choice: '기존 API를 쓴다' },
        };
      }
      yield { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-1' };
    },
  };
}

function makeDeps(prompts: string[], sessionIds: string[] = []): LoopDeps {
  const sdk: SdkQueryFactory = {
    query: (request) => {
      prompts.push(request.prompt);
      if (request.sessionId) sessionIds.push(request.sessionId);
      return fakeHandle(request.prompt);
    },
  };
  return {
    sdk,
    repoRoot: '/tmp',
    workRoot: '/tmp',
    expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
  };
}

function seedBase(db: DatabaseSync): void {
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main')`).run();
}

function setup(): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-resume-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  seedBase(db);
  return { db, dir };
}

test('재시작 resume: 끝나지 않은 run을 닫고 마지막 세션으로 이어서 진행한다', async () => {
  const { db, dir } = setup();
  try {
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'running', 'f1')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, goal_id, role, factory_id) VALUES ('sess-interrupted', 1, 'implement', 'f1')`,
    ).run();
    const runId = insertRun(db, {
      goalId: 1,
      taskId: null,
      role: 'implement',
      factoryId: 'f1',
      trigger: 'start',
      sessionId: 'sess-interrupted',
    });
    const prompts: string[] = [];
    const sessionIds: string[] = [];
    const result = await resumeInterrupted(db, makeDeps(prompts, sessionIds));
    assert.deepEqual(result, { resumed: 1, goals: [1] });
    assert.ok(prompts.some((p) => p.includes('데몬 재시작으로 중단됨')));
    assert.deepEqual(sessionIds, ['sess-interrupted']);
    const oldRun = db
      .prepare(`SELECT ended_at, cost_source FROM runs WHERE id = ?`)
      .get(runId) as { ended_at: string | null; cost_source: string | null };
    assert.ok(oldRun.ended_at !== null);
    assert.equal(oldRun.cost_source, 'unknown');
    const resumed = db
      .prepare(`SELECT trigger, session_id FROM runs WHERE goal_id = 1 AND trigger = 'resume_restart'`)
      .get() as { trigger: string; session_id: string };
    assert.equal(resumed.trigger, 'resume_restart');
    assert.equal(resumed.session_id, 'fake-1');
    const again = await resumeInterrupted(db, makeDeps([]));
    assert.deepEqual(again, { resumed: 0, goals: [] });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('한도 프로브: resetsAt이 지나고 프로브가 통과하면 limited가 풀린다', async () => {
  const { db, dir } = setup();
  try {
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'limited', 'f1')`,
    ).run();
    db.prepare(
      `UPDATE claude_accounts SET limit_status = 'limited', limited_until = '2020-01-01 00:00:00' WHERE id = 1`,
    ).run();
    const result = await probeLimitedGoals(db, makeDeps([]), Date.parse('2026-12-10T00:00:00Z'));
    assert.deepEqual(result, { probed: 1, recovered: 1 });
    const account = db.prepare(`SELECT limit_status, limited_until FROM claude_accounts WHERE id = 1`).get() as {
      limit_status: string;
      limited_until: string | null;
    };
    assert.equal(account.limit_status, 'ok');
    assert.equal(account.limited_until, null);
    assert.equal(getGoal(db, 1)?.status, 'queued');
    const probeEvent = db.prepare(`SELECT kind FROM events WHERE kind = 'limit_probe'`).get() as {
      kind: string;
    };
    assert.equal(probeEvent.kind, 'limit_probe');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('한도 프로브: 같은 계정의 목표를 모두 멈추기 전 단계로 되돌린다', async () => {
  const { db, dir } = setup();
  try {
    const add = db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (?, 1, 't', 'b', 1, ?, 'f1')`,
    );
    const from = ['fixing', 'reviewing', 'running', 'planning'] as const;
    from.forEach((status, index) => {
      add.run(index + 1, status);
      const goal = getGoal(db, index + 1);
      assert.ok(goal);
      assert.equal(setGoalStatus(db, goal, 'limit').ok, true);
    });
    db.prepare(
      `UPDATE claude_accounts SET limit_status = 'limited', limited_until = '2020-01-01 00:00:00' WHERE id = 1`,
    ).run();
    const result = await probeLimitedGoals(db, makeDeps([]), Date.parse('2026-12-10T00:00:00Z'));
    assert.deepEqual(result, { probed: 1, recovered: 4 });
    assert.deepEqual(from.map((_, index) => getGoal(db, index + 1)?.status), [...from]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('한도 프로브: resetsAt 전에는 건드리지 않고 12회를 넘기면 멈춘다', async () => {
  const { db, dir } = setup();
  try {
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'limited', 'f1')`,
    ).run();
    db.prepare(
      `UPDATE claude_accounts SET limit_status = 'limited', limited_until = '2026-12-11 00:00:00' WHERE id = 1`,
    ).run();
    const early = await probeLimitedGoals(db, makeDeps([]), Date.parse('2026-12-10T00:00:00Z'));
    assert.deepEqual(early, { probed: 0, recovered: 0 });
    assert.equal(getGoal(db, 1)?.status, 'limited');
    db.prepare(
      `UPDATE claude_accounts SET limited_until = '2020-01-01 00:00:00' WHERE id = 1`,
    ).run();
    for (let i = 0; i < 12; i++) {
      db.prepare(
        `INSERT INTO events (actor_type, claude_account_id, goal_id, kind, message) VALUES ('daemon', 1, 1, 'limit_probe', 'probe')`,
      ).run();
    }
    const exhausted = await probeLimitedGoals(db, makeDeps([]), Date.parse('2026-12-10T00:00:00Z'));
    assert.deepEqual(exhausted, { probed: 0, recovered: 0 });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('막힘 묶음 처리: 규칙으로 안 풀리는 오래된 막힘은 플래너 run 한 번으로 모은다', async () => {
  const { db, dir } = setup();
  try {
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'running', 'f1')`,
    ).run();
    const runId = insertRun(db, {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
    });
    const planRow = db
      .prepare(
        `INSERT INTO plans (goal_id, version, summary, body, run_id, status) VALUES (1, 1, 's', '{}', ?, 'approved')`,
      )
      .run(runId);
    const taskRow = db
      .prepare(
        `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
         VALUES (1, ?, 't1', 'implement', 'task', '{"verify_cmd":"true"}', '[]', 'blocked')`,
      )
      .run(Number(planRow.lastInsertRowid));
    const taskId = Number(taskRow.lastInsertRowid);
    db.prepare(
      `INSERT INTO blocks (task_id, goal_id, topic, detail, run_id, created_at) VALUES (?, 1, 'public_api', 'API를 바꿔야 한다', ?, '2020-01-01 00:00:00')`,
    ).run(taskId, runId);
    finishRun(db, runId, {
      sessionId: null,
      claudeAccountId: 1,
      accountVerified: true,
      cost: computeRunCost(null, null),
      result: null,
    });
    const prompts: string[] = [];
    const result = await drainBlocks(db, makeDeps(prompts), 1, Date.parse('2020-01-01T00:11:00Z'));
    assert.deepEqual(result, { resolved: 0, batched: true });
    assert.ok(prompts.some((p) => p.startsWith('막힌 작업 묶음 처리')));
    const batchEvent = db.prepare(`SELECT kind FROM events WHERE kind = 'block_batch'`).get() as {
      kind: string;
    };
    assert.equal(batchEvent.kind, 'block_batch');
    const assumption = db
      .prepare(`SELECT source, status FROM decisions WHERE topic = 'public_api'`)
      .get() as { source: string; status: string };
    assert.equal(assumption.source, 'assumption');
    assert.equal(assumption.status, 'active');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
