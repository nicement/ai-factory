import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { runLoop } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';
import {
  ACCOUNT_MAX_CONCURRENCY,
  PILOT_MAX_CONCURRENCY,
  accountMaxConcurrency,
  canStartRunAccountWide,
  canStartRunInFactory,
  countActiveRuns,
  enabledFactoryIds,
  ensureFactories,
  formatKnowledgeForPrompt,
  isFactory2Enabled,
  loadApprovedKnowledge,
} from '../app/daemon/expansion.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

function seedAccount(db: DatabaseSync): void {
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
     VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
}

function openTestDb(): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-expansion-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  seedAccount(db);
  return { db, dir };
}

function insertRun(db: DatabaseSync, factoryId: string, goalId: number): void {
  db.prepare(
    `INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (?, 'implement', ?, 'start')`,
  ).run(goalId, factoryId);
}

test('기본값은 공장 1개, 계정 동시 실행 1개이다', () => {
  const { db, dir } = openTestDb();
  try {
    assert.equal(isFactory2Enabled(db), false);
    assert.equal(accountMaxConcurrency(db), PILOT_MAX_CONCURRENCY);
    assert.deepEqual(enabledFactoryIds(db), ['f1']);
    assert.deepEqual(ensureFactories(db, 1), ['f1']);
    const rows = db.prepare(`SELECT id FROM factories ORDER BY id`).all() as Array<{ id: string }>;
    assert.deepEqual(rows.map((r) => r.id), ['f1']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('공장 2를 켜면 f2가 생기고 병렬 동시 실행이 된다', () => {
  const { db, dir } = openTestDb();
  try {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('factory2_enabled', '1')`).run();
    assert.equal(isFactory2Enabled(db), true);
    assert.equal(accountMaxConcurrency(db), ACCOUNT_MAX_CONCURRENCY);
    assert.deepEqual(enabledFactoryIds(db), ['f1', 'f2']);
    assert.deepEqual(ensureFactories(db, 1), ['f1', 'f2']);
    const rows = db.prepare(`SELECT id, max_concurrency FROM factories ORDER BY id`).all() as Array<{
      id: string;
      max_concurrency: number;
    }>;
    assert.deepEqual(
      rows.map((r) => ({ id: r.id, max_concurrency: r.max_concurrency })),
      [
        { id: 'f1', max_concurrency: 4 },
        { id: 'f2', max_concurrency: 4 },
      ],
    );
    assert.deepEqual(ensureFactories(db, 1), ['f1', 'f2']);
    const count = db.prepare(`SELECT COUNT(*) AS c FROM factories`).get() as { c: number };
    assert.equal(count.c, 2);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('계정 동시 실행 상한은 진행 중인 run 수로 잰다', () => {
  const { db, dir } = openTestDb();
  try {
    ensureFactories(db, 1);
    db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'practice/repo')`).run();
    db.prepare(`INSERT INTO goals (id, repo_id, title, body, created_by) VALUES (1, 1, 'g', 'b', 1)`).run();
    assert.equal(countActiveRuns(db), 0);
    assert.equal(canStartRunAccountWide(db), true);
    insertRun(db, 'f1', 1);
    assert.equal(countActiveRuns(db), 1);
    assert.equal(canStartRunAccountWide(db), true);
    assert.equal(canStartRunInFactory(db, 'f1'), true);
    db.prepare(`INSERT INTO settings (key, value) VALUES ('factory2_enabled', '1')`).run();
    ensureFactories(db, 1);
    assert.equal(canStartRunAccountWide(db), true);
    assert.equal(canStartRunInFactory(db, 'f2'), true);
    assert.equal(canStartRunInFactory(db, 'f1'), true);
    insertRun(db, 'f2', 1);
    assert.equal(countActiveRuns(db), 2);
    assert.equal(canStartRunAccountWide(db), true);
    assert.equal(canStartRunInFactory(db, 'f2'), true);
    db.prepare(`UPDATE runs SET ended_at = datetime('now') WHERE factory_id = 'f1'`).run();
    assert.equal(countActiveRuns(db), 1);
    assert.equal(canStartRunAccountWide(db), true);
    assert.equal(canStartRunInFactory(db, 'f1'), true);
    assert.equal(canStartRunInFactory(db, 'f9'), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('승인된 knowledge만 다른 공장 세션에 주입된다', () => {
  const { db, dir } = openTestDb();
  try {
    db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'practice/a'), (2, 'practice/b')`).run();
    db.prepare(
      `INSERT INTO knowledge (scope, repo_id, title, body, status) VALUES
       ('global', NULL, '전역 교훈', 'README는 한 줄만 바꾼다', 'approved'),
       ('repo', 1, '레포 교훈', '테스트는 node --test로 돌린다', 'approved'),
       ('repo', 2, '다른 레포 교훈', '보이면 안 된다', 'approved'),
       ('global', NULL, '제안 중', '보이면 안 된다', 'proposed'),
       ('global', NULL, '폐기됨', '보이면 안 된다', 'retired')`,
    ).run();
    const rows = loadApprovedKnowledge(db, 1);
    assert.deepEqual(
      rows.map((r) => r.title),
      ['전역 교훈', '레포 교훈'],
    );
    const prompt = formatKnowledgeForPrompt(rows);
    assert.match(prompt, /전역 교훈: README는 한 줄만 바꾼다/);
    assert.match(prompt, /레포 교훈: 테스트는 node --test로 돌린다/);
    assert.equal(formatKnowledgeForPrompt([]), '');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PLAN_DRAFT = {
  summary: 'README에 한 줄을 추가한다',
  decisions: [{ topic: 'readme_line', choice: '마지막 줄에 한 줄 추가', rationale: '범위를 한 줄로 한정한다' }],
  tasks: [
    {
      key: 'readme-line',
      kind: 'implement',
      title: 'README 한 줄 추가',
      depends_on: [],
      contract: {
        spec: 'README.md 마지막 줄에 한 줄을 추가한다',
        acceptance: 'README.md에 추가된 줄이 있다',
        scope_in: ['README.md'],
        scope_out: ['그 외 파일'],
        owned_paths: ['README.md'],
        defaults: ['기존 내용을 바꾸지 않는다'],
        verify_cmd: 'grep -q "한 줄 추가" README.md',
        topics: ['readme'],
      },
    },
  ],
};

const PLAN_DRAFT_WITH_VERIFY = {
  ...PLAN_DRAFT,
  tasks: [
    ...PLAN_DRAFT.tasks,
    {
      key: 'check-readme',
      kind: 'verify',
      title: 'README 확인',
      depends_on: ['readme-line'],
      contract: {
        spec: 'README.md에 추가된 줄이 있는지 확인한다',
        acceptance: 'grep이 추가된 줄을 찾는다',
        scope_in: ['README.md'],
        scope_out: ['그 외 파일'],
        owned_paths: ['README.md'],
        defaults: ['기존 내용을 바꾸지 않는다'],
        verify_cmd: 'grep -q "한 줄 추가" README.md',
        topics: ['readme'],
      },
    },
  ],
};

const REVIEW_DRAFT = { verdict: 'pass', findings: [], assumptions: [] };

function fakeHandle(messages: unknown[]): QueryHandle {
  return {
    async accountInfo() {
      return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
    },
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message;
    },
  };
}

function makeFakeSdk(prompts: string[]): SdkQueryFactory {
  return {
    query(request) {
      prompts.push(request.prompt);
      if (request.prompt.startsWith('Plan goal 2')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-plan-2' },
          { type: 'tool_use', tool_name: 'submit_plan', input: PLAN_DRAFT_WITH_VERIFY },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-plan-2' },
        ]);
      }
      if (request.prompt.startsWith('Plan goal')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-plan-1' },
          { type: 'tool_use', tool_name: 'submit_plan', input: PLAN_DRAFT },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-plan-1' },
        ]);
      }
      if (request.prompt.startsWith('implement task') || request.prompt.startsWith('fix task')) {
        const cwd = request.cwd ?? '';
        fs.mkdirSync(cwd, { recursive: true });
        fs.writeFileSync(path.join(cwd, 'README.md'), '# 연습\n한 줄 추가: AI factory 연습 목표.\n');
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-impl-1' },
          { type: 'assistant', text: 'done' },
          { type: 'result', subtype: 'success', total_cost_usd: 0.02, session_id: 'fake-impl-1' },
        ]);
      }
      if (request.prompt.startsWith('verify task')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-verify-1' },
          { type: 'assistant', text: 'verified' },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-verify-1' },
        ]);
      }
      if (request.prompt.startsWith('Review goal')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-review-1' },
          { type: 'tool_use', tool_name: 'submit_review', input: REVIEW_DRAFT },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-review-1' },
        ]);
      }
      return fakeHandle([
        { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-other' },
      ]);
    },
  };
}

function seedTwoGoals(db: DatabaseSync, factory2: boolean): void {
  if (factory2) {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('factory2_enabled', '1')`).run();
  }
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/a', 'main'), (2, 'practice/b', 'main')`).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status)
     VALUES (1, 1, 'README 한 줄 수정 A', 'README.md 마지막 줄에 한 줄을 추가한다', 1, 'queued'),
            (2, 2, 'README 한 줄 수정 B', 'README.md 마지막 줄에 한 줄을 추가한다', 1, 'queued')`,
  ).run();
}

function makeDeps(workRoot: string, sdk: SdkQueryFactory): LoopDeps {
  return {
    sdk,
    repoRoot: workRoot,
    workRoot,
    expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    approvePlan: () => true,
    executeGit: () => {},
    verify: () => true,
  };
}

test('공장 2가 켜지면 두 목표가 각자 공장에서 PR까지 간다', async () => {
  const { db, dir } = openTestDb();
  try {
    seedTwoGoals(db, true);
    db.prepare(
      `INSERT INTO knowledge (scope, repo_id, title, body, status) VALUES ('global', NULL, 'README 규칙', 'README는 한 줄만 바꾼다', 'approved')`,
    ).run();
    const workRoot = path.join(dir, 'worktrees');
    fs.mkdirSync(workRoot, { recursive: true });
    const prompts: string[] = [];
    const summary = await runLoop(db, makeDeps(workRoot, makeFakeSdk(prompts)));
    assert.equal(summary.readyToMerge, 2);
    const goals = db.prepare(`SELECT id, factory_id, status FROM goals ORDER BY id`).all() as Array<{
      id: number;
      factory_id: string;
      status: string;
    }>;
    assert.deepEqual(
      goals.map((g) => ({ id: g.id, factory_id: g.factory_id, status: g.status })),
      [
        { id: 1, factory_id: 'f1', status: 'ready_to_merge' },
        { id: 2, factory_id: 'f2', status: 'ready_to_merge' },
      ],
    );
    const runsByFactory = db
      .prepare(`SELECT factory_id, COUNT(*) AS c FROM runs GROUP BY factory_id ORDER BY factory_id`)
      .all() as Array<{ factory_id: string; c: number }>;
    assert.deepEqual(
      runsByFactory.map((r) => r.factory_id),
      ['f1', 'f2'],
    );
    assert.ok(runsByFactory.every((r) => r.c > 0));
    const deferred = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'concurrency'`).get() as {
      c: number;
    };
    assert.equal(deferred.c, 0);
    const verifyTask = db
      .prepare(`SELECT status, branch, worktree_path FROM tasks WHERE goal_id = 2 AND kind = 'verify'`)
      .get() as { status: string; branch: string; worktree_path: string };
    const implTask = db
      .prepare(`SELECT branch, worktree_path FROM tasks WHERE goal_id = 2 AND kind = 'implement'`)
      .get() as { branch: string; worktree_path: string };
    assert.equal(verifyTask.status, 'done');
    assert.equal(verifyTask.branch, implTask.branch);
    assert.equal(verifyTask.worktree_path, implTask.worktree_path);
    const verifyRun = db
      .prepare(`SELECT role FROM runs WHERE goal_id = 2 AND role = 'verify'`)
      .get() as { role: string };
    assert.equal(verifyRun.role, 'verify');
    assert.ok(prompts.some((p) => p.includes('README 규칙')));
    assert.ok(prompts.some((p) => p.startsWith('verify task check-readme')));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('공장 1에서도 목표가 병렬로 배정된다', async () => {
  const { db, dir } = openTestDb();
  try {
    seedTwoGoals(db, false);
    const workRoot = path.join(dir, 'worktrees');
    fs.mkdirSync(workRoot, { recursive: true });
    const deps = makeDeps(workRoot, makeFakeSdk([]));
    const first = await runLoop(db, deps);
    assert.equal(first.readyToMerge, 2);
    const afterFirst = db.prepare(`SELECT id, factory_id, status FROM goals ORDER BY id`).all() as Array<{
      id: number;
      factory_id: string | null;
      status: string;
    }>;
    assert.deepEqual(
      afterFirst.map((g) => ({ id: g.id, factory_id: g.factory_id, status: g.status })),
      [
        { id: 1, factory_id: 'f1', status: 'ready_to_merge' },
        { id: 2, factory_id: 'f1', status: 'ready_to_merge' },
      ],
    );
    const second = await runLoop(db, deps);
    assert.equal(second.readyToMerge, 0);
    const afterSecond = db.prepare(`SELECT id, factory_id, status FROM goals ORDER BY id`).all() as Array<{
      id: number;
      factory_id: string;
      status: string;
    }>;
    assert.deepEqual(
      afterSecond.map((g) => ({ id: g.id, factory_id: g.factory_id, status: g.status })),
      [
        { id: 1, factory_id: 'f1', status: 'ready_to_merge' },
        { id: 2, factory_id: 'f1', status: 'ready_to_merge' },
      ],
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
