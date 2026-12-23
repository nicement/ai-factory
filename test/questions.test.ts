import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { insertRun } from '../app/daemon/sessions.ts';
import {
  lookupDecision,
  findRule,
  matchesTopicPattern,
  recordAssumption,
  resolveBlock,
  judgeAssumptions,
  shouldRunBlockBatch,
} from '../app/daemon/questions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

function setup(): { db: DatabaseSync; dir: string; runId: number; taskId: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-questions-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'k', 'hk')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'practice/repo')`).run();
  db.prepare(`INSERT INTO goals (id, repo_id, title, body, created_by) VALUES (1, 1, 't', 'b', 1)`).run();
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
       VALUES (1, ?, 'readme-line', 'implement', 'README 한 줄', '{"verify_cmd":"true"}', '[]', 'todo')`,
    )
    .run(Number(planRow.lastInsertRowid));
  return { db, dir, runId, taskId: Number(taskRow.lastInsertRowid) };
}

function insertBlock(
  db: DatabaseSync,
  taskId: number,
  runId: number,
  topic: string,
): number {
  const row = db
    .prepare(
      `INSERT INTO blocks (task_id, goal_id, topic, detail, run_id) VALUES (?, 1, ?, '막힘', ?)`,
    )
    .run(taskId, topic, runId);
  return Number(row.lastInsertRowid);
}

test('결정 캐시: 같은 topic은 한 번 답하면 다시 묻지 않는다', () => {
  const { db, dir } = setup();
  try {
    assert.equal(lookupDecision(db, 1, 'readme_line'), null);
    db.prepare(
      `INSERT INTO decisions (goal_id, topic, choice, source, status) VALUES (1, 'readme_line', '마지막 줄에 추가', 'plan', 'active')`,
    ).run();
    const cached = lookupDecision(db, 1, 'readme_line');
    assert.equal(cached?.choice, '마지막 줄에 추가');
    assert.equal(lookupDecision(db, 1, 'other_topic'), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('규칙 패턴: 정확 일치와 접두사 패턴이 topic을 가른다', () => {
  assert.equal(matchesTopicPattern('new_dependency', 'new_dependency'), true);
  assert.equal(matchesTopicPattern('new_dependency', 'new_dependency:lodash'), true);
  assert.equal(matchesTopicPattern('new_dependency', 'other'), false);
  assert.equal(matchesTopicPattern('db_*', 'db_schema'), true);
  assert.equal(matchesTopicPattern('db_*', 'api_call'), false);
  const { db, dir } = setup();
  try {
    assert.equal(findRule(db, 'new_dependency', 1), null);
    db.prepare(
      `INSERT INTO rules (scope, topic_pattern, answer, created_by) VALUES ('global', 'new_dependency', '내장 기능만 쓴다', 1)`,
    ).run();
    assert.equal(findRule(db, 'new_dependency', 1)?.answer, '내장 기능만 쓴다');
    assert.equal(findRule(db, 'scope_out', 1), null);
    db.prepare(
      `UPDATE rules SET enabled = 0 WHERE topic_pattern = 'new_dependency'`,
    ).run();
    assert.equal(findRule(db, 'new_dependency', 1), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('막힘 해결: 규칙이 먼저, 없으면 캐시, 둘 다 없으면 묶음 처리다', () => {
  const { db, dir, runId, taskId } = setup();
  try {
    db.prepare(
      `INSERT INTO rules (scope, topic_pattern, answer, created_by) VALUES ('global', 'new_dependency', '내장 기능만 쓴다', 1)`,
    ).run();
    const ruleBlock = insertBlock(db, taskId, runId, 'new_dependency');
    const ruleResult = resolveBlock(db, { blockId: ruleBlock, goalId: 1, runId });
    assert.equal(ruleResult.resolution, 'rule');
    assert.ok((ruleResult.decisionId ?? 0) > 0);
    const ruleBlockRow = db.prepare(`SELECT status, resolved_by FROM blocks WHERE id = ?`).get(ruleBlock) as {
      status: string;
      resolved_by: string;
    };
    assert.equal(ruleBlockRow.status, 'resolved');
    assert.equal(ruleBlockRow.resolved_by, 'rule');
    db.prepare(
      `INSERT INTO decisions (goal_id, topic, choice, source, status) VALUES (1, 'scope_out', '범위 밖은 건드리지 않는다', 'plan', 'active')`,
    ).run();
    const cacheBlock = insertBlock(db, taskId, runId, 'scope_out');
    const cacheResult = resolveBlock(db, { blockId: cacheBlock, goalId: 1, runId });
    assert.equal(cacheResult.resolution, 'cache');
    const unknownBlock = insertBlock(db, taskId, runId, 'public_api');
    assert.deepEqual(resolveBlock(db, { blockId: unknownBlock, goalId: 1, runId }), {
      resolution: 'batch',
    });
    const unknownRow = db.prepare(`SELECT status FROM blocks WHERE id = ?`).get(unknownBlock) as {
      status: string;
    };
    assert.equal(unknownRow.status, 'open');
    assert.deepEqual(resolveBlock(db, { blockId: ruleBlock, goalId: 1, runId }), {
      resolution: 'batch',
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('가정: 기록하면 바로 적용되고 리뷰 판정이 fix 작업을 만든다', () => {
  const { db, dir, runId, taskId } = setup();
  try {
    const decisionId = recordAssumption(db, {
      goalId: 1,
      taskId,
      runId,
      topic: 'readme_line',
      choice: '마지막 줄에 추가',
      rationale: '되돌릴 수 있다',
    });
    const row = db.prepare(`SELECT source, status FROM decisions WHERE id = ?`).get(decisionId) as {
      source: string;
      status: string;
    };
    assert.equal(row.source, 'assumption');
    assert.equal(row.status, 'active');
    const judged = judgeAssumptions(db, 1, runId, [
      { decision_id: decisionId, verdict: 'rejected', reason: '줄 위치가 틀렸다' },
    ]);
    assert.deepEqual(judged, { accepted: 0, rejected: 1, fixKeys: [`fix-${decisionId}`] });
    const decided = db.prepare(`SELECT status FROM decisions WHERE id = ?`).get(decisionId) as {
      status: string;
    };
    assert.equal(decided.status, 'rejected');
    const fix = db.prepare(`SELECT key, kind, status FROM tasks WHERE key = ?`).get(`fix-${decisionId}`) as {
      key: string;
      kind: string;
      status: string;
    };
    assert.equal(fix.kind, 'fix');
    assert.equal(fix.status, 'todo');
    const acceptedId = recordAssumption(db, {
      goalId: 1,
      taskId,
      runId,
      topic: 'other',
      choice: '그대로 둔다',
    });
    const judged2 = judgeAssumptions(db, 1, runId, [
      { decision_id: acceptedId, verdict: 'accepted' },
    ]);
    assert.deepEqual(judged2, { accepted: 1, rejected: 0, fixKeys: [] });
    assert.equal(
      (db.prepare(`SELECT status FROM decisions WHERE id = ?`).get(acceptedId) as { status: string }).status,
      'active',
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('묶음 처리: 10분 넘은 막힘이나 실행할 작업이 없을 때만 플래너가 뜬다', () => {
  const { db, dir, runId, taskId } = setup();
  try {
    assert.deepEqual(shouldRunBlockBatch(db, 1), { due: false });
    assert.deepEqual(shouldRunBlockBatch(db, 1, Date.now(), { reviewFinished: true }), {
      due: true,
      reason: 'review_finished',
    });
    const blockId = insertBlock(db, taskId, runId, 'public_api');
    db.prepare(`UPDATE blocks SET created_at = '2020-01-01 00:00:00' WHERE id = ?`).run(blockId);
    assert.deepEqual(shouldRunBlockBatch(db, 1, Date.parse('2020-01-01T00:11:00Z')), {
      due: true,
      reason: 'oldest_block_overdue',
    });
    db.prepare(`UPDATE blocks SET created_at = datetime('now') WHERE id = ?`).run(blockId);
    db.prepare(`UPDATE tasks SET status = 'blocked' WHERE id = ?`).run(taskId);
    assert.deepEqual(shouldRunBlockBatch(db, 1), { due: true, reason: 'no_runnable_tasks' });
    db.prepare(`UPDATE tasks SET status = 'todo' WHERE id = ?`).run(taskId);
    assert.deepEqual(shouldRunBlockBatch(db, 1), { due: false });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
