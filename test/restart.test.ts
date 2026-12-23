import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import {
  deriveRetryTarget,
  getGoal,
  restartInstructionPrompt,
} from '../app/daemon/core.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

function setup(): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-restart-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main')`).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'waiting_human', 'f1')`,
  ).run();
  db.prepare(
    `INSERT INTO runs (id, goal_id, role, factory_id, trigger) VALUES (1, 1, 'planner', 'f1', 'start')`,
  ).run();
  db.prepare(
    `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved')`,
  ).run();
  return { db, dir };
}

function addTask(db: DatabaseSync, key: string, kind: string, status: string): void {
  db.prepare(
    `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status) VALUES (1, 1, ?, ?, ?, '{}', '[]', ?)`,
  ).run(key, kind, key, status);
}

test('restart target: PR이 이미 있으면 구현을 다시 거치지 않고 리뷰부터 재개한다', () => {
  const { db, dir } = setup();
  try {
    addTask(db, 'core', 'implement', 'done');
    addTask(db, 'ui', 'implement', 'done');
    db.prepare(
      `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (1, 'pr', 'https://github.com/practice/repo/pull/2', 't')`,
    ).run();
    const goal = getGoal(db, 1);
    assert.ok(goal);
    assert.equal(deriveRetryTarget(db, goal, {}), 'reviewing');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart target: 남은 수정 작업이 있으면 수정 단계부터 재개한다', () => {
  const { db, dir } = setup();
  try {
    addTask(db, 'core', 'implement', 'done');
    addTask(db, 'FIX1', 'fix', 'failed');
    db.prepare(
      `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (1, 'pr', 'https://github.com/practice/repo/pull/2', 't')`,
    ).run();
    const goal = getGoal(db, 1);
    assert.ok(goal);
    assert.equal(deriveRetryTarget(db, goal, {}), 'fixing');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart instruction: 계획을 반려하며 적은 의견이 다음 계획에 전달된다', () => {
  const { db, dir } = setup();
  try {
    db.prepare(`UPDATE plans SET status = 'rejected', decided_note = '모바일만 고치세요' WHERE id = 1`).run();
    assert.match(restartInstructionPrompt(db, 1), /rejected the last plan and wants this changed: 모바일만 고치세요/);
    db.prepare(
      `INSERT INTO plans (goal_id, version, summary, body, run_id, status) VALUES (1, 2, 's', '{}', 1, 'approved')`,
    ).run();
    assert.equal(restartInstructionPrompt(db, 1), '');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart instruction: 마스터 지시는 다음 세션 프롬프트에 남고 단순 재시작은 제외한다', () => {
  const { db, dir } = setup();
  try {
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt, status, answer, answered_at)
       VALUES (1, 'question', 'q', 'answered', '다시 시작', datetime('now'))`,
    ).run();
    assert.equal(restartInstructionPrompt(db, 1), '');
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt, status, answer, answered_at)
       VALUES (1, 'question', 'q', 'answered', '마스터 판단으로 재시도: submit_review 판정을 반드시 제출하세요', datetime('now'))`,
    ).run();
    assert.match(restartInstructionPrompt(db, 1), /submit_review 판정을 반드시 제출하세요/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
