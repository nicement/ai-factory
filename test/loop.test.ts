import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import {
  runLoop,
  runSession,
  applyPendingControls,
  dispatchQueuedGoals,
  deriveRetryTarget,
  getGoal,
} from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, QueryRequest, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'factory-test',
  GIT_AUTHOR_EMAIL: 'factory@test',
  GIT_COMMITTER_NAME: 'factory-test',
  GIT_COMMITTER_EMAIL: 'factory@test',
};

const PLAN_DRAFT = {
  summary: 'README에 한 줄을 추가한다',
  decisions: [
    {
      topic: 'readme_line',
      choice: '마지막 줄에 한 줄 추가',
      rationale: '범위를 한 줄로 한정한다',
    },
  ],
  tasks: [
    {
      key: 'readme-line',
      kind: 'implement',
      title: 'README 한 줄 추가',
      depends_on: [],
      contract: {
        spec: 'README.md 마지막 줄에 한 줄을 추가한다',
        acceptance: 'README.md에 추가된 줄이 있고 git log에 커밋이 있다',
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

function fakeHandle(messages: unknown[], email = 'owner@example.com'): QueryHandle {
  return {
    async accountInfo() {
      return { email, organization: 'Owner Org', subscriptionType: 'Claude Max' };
    },
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message;
    },
  };
}

function makeFakeSdk(email = 'owner@example.com'): SdkQueryFactory {
  return {
    query(request) {
      if (request.prompt.startsWith('Plan goal')) {
        return fakeHandle(
          [
            { type: 'system', subtype: 'init', session_id: 'fake-plan-1' },
            { type: 'tool_use', tool_name: 'submit_plan', input: PLAN_DRAFT },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-plan-1' },
          ],
          email,
        );
      }
      if (request.prompt.startsWith('implement task') || request.prompt.startsWith('fix task')) {
        const cwd = request.cwd ?? '';
        fs.appendFileSync(path.join(cwd, 'README.md'), '한 줄 추가: AI factory 연습 목표.\n');
        execFileSync('git', ['-C', cwd, 'add', 'README.md']);
        execFileSync('git', ['-C', cwd, 'commit', '-q', '-m', 'README 한 줄 수정'], {
          env: GIT_ENV,
        });
        return fakeHandle(
          [
            { type: 'system', subtype: 'init', session_id: 'fake-impl-1' },
            { type: 'assistant', text: 'done' },
            { type: 'result', subtype: 'success', total_cost_usd: 0.02, session_id: 'fake-impl-1' },
          ],
          email,
        );
      }
      if (request.prompt.startsWith('Review goal')) {
        return fakeHandle(
          [
            { type: 'system', subtype: 'init', session_id: 'fake-review-1' },
            { type: 'tool_use', tool_name: 'submit_review', input: REVIEW_DRAFT },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-review-1' },
          ],
          email,
        );
      }
      return fakeHandle(
        [{ type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-other' }],
        email,
      );
    },
  };
}

function seedDb(db: DatabaseSync, dailyBudget: number | null = 10): void {
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
     VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(
    `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'factory 1', 1, ?)`,
  ).run(dailyBudget);
  db.prepare(
    `INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'practice/repo', 'main', 'f1')`,
  ).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status)
     VALUES (1, 1, 'README 한 줄 수정', 'README.md 마지막 줄에 한 줄을 추가한다', 1, 'queued')`,
  ).run();
}

function makePracticeRepo(dir: string): { repoRoot: string; origin: string; workRoot: string } {
  const origin = path.join(dir, 'practice.git');
  const repoRoot = path.join(dir, 'practice');
  const workRoot = path.join(dir, 'worktrees');
  execFileSync('git', ['init', '--bare', '-q', origin]);
  execFileSync('git', ['clone', '-q', origin, repoRoot]);
  execFileSync('git', ['-C', repoRoot, 'checkout', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# 연습 레포\n');
  execFileSync('git', ['-C', repoRoot, 'add', 'README.md']);
  execFileSync('git', ['-C', repoRoot, 'commit', '-q', '-m', 'initial'], { env: GIT_ENV });
  execFileSync('git', ['-C', repoRoot, 'push', '-q', '-u', 'origin', 'main']);
  execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  fs.mkdirSync(workRoot, { recursive: true });
  return { repoRoot, origin, workRoot };
}

function makeRecordingExecuteGit(calls: string[][]): (argv: string[]) => void {
  return (argv: string[]) => {
    if (argv[0] === 'gh') {
      calls.push(argv);
      return;
    }
    execFileSync(argv[0], argv.slice(1), { stdio: 'pipe', env: GIT_ENV });
  };
}

function makeDeps(
  repoRoot: string,
  workRoot: string,
  sdk: SdkQueryFactory,
  approvePlan: (goalId: number, planId: number) => boolean = () => true,
  ghCalls: string[][] = [],
): LoopDeps {
  return {
    sdk,
    repoRoot,
    workRoot,
    expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    approvePlan,
    executeGit: makeRecordingExecuteGit(ghCalls),
    gitOutput: (argv: string[]) => {
      if (argv[0] === 'gh') {
        ghCalls.push(argv);
        return 'https://github.com/practice/repo/pull/1\n';
      }
      return execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8', env: GIT_ENV });
    },
  };
}

function goalStatus(db: DatabaseSync, id = 1): string {
  const row = db.prepare(`SELECT status FROM goals WHERE id = ?`).get(id) as { status: string };
  return row.status;
}

test('가짜 SDK로 queued에서 ready_to_merge까지 간다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, origin, workRoot } = makePracticeRepo(dir);
    const ghCalls: string[][] = [];
    const deps = makeDeps(repoRoot, workRoot, makeFakeSdk(), () => true, ghCalls);
    const summary = await runLoop(db, deps);
    assert.equal(summary.readyToMerge, 1);
    assert.equal(goalStatus(db), 'ready_to_merge');
    const task = db
      .prepare(`SELECT status, branch, worktree_path FROM tasks WHERE goal_id = 1`)
      .get() as { status: string; branch: string; worktree_path: string };
    assert.equal(task.status, 'done');
    assert.equal(task.branch, 'factory/f1/g1-readme-line-t1');
    const worktreeAbs = path.join(workRoot, task.worktree_path);
    const readme = fs.readFileSync(path.join(worktreeAbs, 'README.md'), 'utf-8');
    assert.match(readme, /한 줄 추가/);
    const log = execFileSync('git', ['-C', worktreeAbs, 'log', '--oneline']).toString();
    assert.match(log, /README 한 줄 수정/);
    const pr = db
      .prepare(`SELECT ref, note FROM artifacts WHERE goal_id = 1 AND kind = 'pr'`)
      .get() as { ref: string; note: string };
    assert.equal(pr.ref, 'https://github.com/practice/repo/pull/1');
    assert.equal(pr.note, 'README 한 줄 수정');
    const prEvent = db
      .prepare(`SELECT message, data FROM events WHERE goal_id = 1 AND kind = 'pr'`)
      .get() as { message: string; data: string };
    assert.match(prEvent.message, /^gh pr create -R practice\/repo --base main --head factory\/f1\/g1-readme-line-t1 --title README 한 줄 수정 --body /);
    const prData = JSON.parse(prEvent.data) as { base: string };
    assert.equal(prData.base, 'main');
    assert.deepEqual(ghCalls, [
      [
        'gh',
        'pr',
        'create',
        '-R',
        'practice/repo',
        '--base',
        'main',
        '--head',
        'factory/f1/g1-readme-line-t1',
        '--title',
        'README 한 줄 수정',
        '--body',
        'Goal 1: README 한 줄 수정\nBranch: factory/f1/g1-readme-line-t1\nBase: main',
      ],
    ]);
    const runs = db
      .prepare(`SELECT role, account_verified FROM runs WHERE goal_id = 1 ORDER BY id`)
      .all() as Array<{ role: string; account_verified: number }>;
    assert.deepEqual(
      runs.map((r) => r.role),
      ['planner', 'implement', 'planner', 'review'],
    );
    assert.ok(runs.every((r) => r.account_verified === 1));
    const messages = db
      .prepare(`SELECT COUNT(*) AS c FROM run_messages`)
      .get() as { c: number };
    assert.ok(messages.c >= 3);
    const originBranches = execFileSync('git', ['-C', origin, 'branch', '--format=%(refname:short)'])
      .toString()
      .trim();
    assert.equal(originBranches, 'factory/f1/g1-readme-line-t1\nmain');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('push가 실패하면 pr artifact가 없고 목표가 waiting_human이 된다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    const deps = makeDeps(repoRoot, workRoot, makeFakeSdk());
    deps.executeGit = (argv: string[]) => {
      if (argv.includes('push')) throw new Error('push failed: remote rejected');
      if (argv[0] === 'gh') return;
      execFileSync(argv[0], argv.slice(1), { stdio: 'pipe', env: GIT_ENV });
    };
    const summary = await runLoop(db, deps);
    assert.equal(goalStatus(db), 'waiting_human');
    const pr = db
      .prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE goal_id = 1 AND kind = 'pr'`)
      .get() as { c: number };
    assert.equal(pr.c, 0);
    const branch = db
      .prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE goal_id = 1 AND kind = 'branch'`)
      .get() as { c: number };
    assert.equal(branch.c, 0);
    const err = db
      .prepare(`SELECT message FROM events WHERE goal_id = 1 AND kind = 'error' ORDER BY id DESC LIMIT 1`)
      .get() as { message: string };
    assert.match(err.message, /push\/pr failed/);
    assert.equal(summary.waitingHuman, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SDK deny-list: the guard passed by runSession denies credential reads and printenv', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    let captured: QueryRequest[] = [];
    const sdk: SdkQueryFactory = {
      query(request) {
        captured.push(request);
        return fakeHandle([
          { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-deny-1' },
        ]);
      },
    };
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'README.md'), '# work\n');
    const deps = makeDeps(dir, dir, sdk);
    await runSession(db, deps, {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
      prompt: 'Plan goal 1',
      cwd: workDir,
    });
    assert.equal(captured.length, 1);
    const request = captured[0] as QueryRequest;
    assert.ok(request.allowedTools?.includes('Read'));
    assert.ok(request.canUseTool);
    const guard = request.canUseTool;
    assert.equal(
      (await guard('Read', { file_path: path.join(os.homedir(), '.claude', '.credentials.json') })).behavior,
      'deny',
    );
    assert.equal((await guard('Read', { file_path: '/etc/passwd' })).behavior, 'deny');
    assert.equal((await guard('Bash', { command: 'printenv' })).behavior, 'deny');
    assert.equal((await guard('Bash', { command: 'env | sort' })).behavior, 'deny');
    assert.equal((await guard('Read', { file_path: path.join(workDir, 'README.md') })).behavior, 'allow');
    assert.equal((await guard('Bash', { command: 'ls' })).behavior, 'allow');
    assert.equal((await guard('UnknownTool', {})).behavior, 'deny');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('known secrets: knownSecrets passed to runSession redact stored messages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const sdk: SdkQueryFactory = {
      query() {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-secret-1' },
          { type: 'assistant', text: 'leaked planted-secret-value-123 here' },
          { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-secret-1' },
        ]);
      },
    };
    const deps: LoopDeps = {
      ...makeDeps(dir, dir, sdk),
      knownSecrets: [{ name: 'FACTORY_TEST_TOKEN', value: 'planted-secret-value-123' }],
    };
    const outcome = await runSession(db, deps, {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
      prompt: 'Plan goal 1',
      toolResultFiles: [{ toolUseId: 'tool-1', content: 'also planted-secret-value-123' }],
    });
    assert.ok(outcome.runId > 0);
    const rows = db
      .prepare(`SELECT body FROM run_messages WHERE run_id = ? ORDER BY seq`)
      .all(outcome.runId) as Array<{ body: string }>;
    assert.ok(rows.length >= 2);
    for (const row of rows) {
      assert.equal(row.body.includes('planted-secret-value-123'), false);
    }
    assert.ok(rows.some((r) => r.body.includes('«REDACTED:env:FACTORY_TEST_TOKEN»')));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plan을 거절하면 planning으로 돌아가고 task가 없다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    const deps = makeDeps(repoRoot, workRoot, makeFakeSdk(), () => false);
    await runLoop(db, deps);
    assert.equal(goalStatus(db), 'planning');
    const count = db
      .prepare(`SELECT COUNT(*) AS c FROM tasks WHERE goal_id = 1`)
      .get() as { c: number };
    assert.equal(count.c, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pause control이 있으면 실행하지 않고 paused가 된다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    db.prepare(`INSERT INTO controls (goal_id, action, requested_by) VALUES (1, 'pause', 1)`).run();
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    const deps = makeDeps(repoRoot, workRoot, makeFakeSdk());
    const summary = await runLoop(db, deps);
    assert.equal(goalStatus(db), 'paused');
    assert.equal(summary.waitingHuman, 1);
    const runs = db.prepare(`SELECT COUNT(*) AS c FROM runs`).get() as { c: number };
    assert.equal(runs.c, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('계정이 다르면 planner run이 실패하고 목표가 failed가 된다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    const deps = makeDeps(repoRoot, workRoot, makeFakeSdk('other@example.com'));
    await runLoop(db, deps);
    assert.equal(goalStatus(db), 'failed');
    const run = db
      .prepare(`SELECT account_verified FROM runs WHERE goal_id = 1`)
      .get() as { account_verified: number };
    assert.equal(run.account_verified, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('일일 예산이 0이면 run을 시작하지 않고 예산 deferral로 본다 (계정 limited 아님)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db, 0);
    const deps = makeDeps('/tmp', '/tmp', makeFakeSdk());
    const outcome = await runSession(db, deps, {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
      prompt: 'Plan goal 1',
    });
    assert.equal(outcome.limited, false);
    assert.equal(outcome.blockedUnit, 'factory_daily_budget');
    assert.equal(outcome.runId, 0);
    const runs = db.prepare(`SELECT COUNT(*) AS c FROM runs`).get() as { c: number };
    assert.equal(runs.c, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('queued 목표는 factory가 없어도 dispatch되지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'practice/repo')`).run();
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, 't', 'b', 1, 'queued')`,
    ).run();
    const result = dispatchQueuedGoals(db);
    assert.equal(result.dispatched, 0);
    assert.equal(result.skipped, 1);
    assert.equal(goalStatus(db), 'queued');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reassign control은 queued일 때만 factory를 바꾼다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    db.prepare(
      `INSERT INTO controls (goal_id, action, payload, requested_by) VALUES (1, 'reassign', '{"factory_id":"f1"}', 1)`,
    ).run();
    const result = applyPendingControls(db, 1);
    assert.deepEqual(result, { paused: false, cancelled: false });
    const goal = db
      .prepare(`SELECT factory_id FROM goals WHERE id = 1`)
      .get() as { factory_id: string };
    assert.equal(goal.factory_id, 'f1');
    const control = db
      .prepare(`SELECT result FROM controls WHERE goal_id = 1`)
      .get() as { result: string };
    assert.equal(control.result, 'reassigned');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('리뷰 changes면 수정 태스크가 같은 worktree에서 돌고 브랜치가 다시 push된다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, origin, workRoot } = makePracticeRepo(dir);
    const ghCalls: string[][] = [];
    let reviewCount = 0;
    const reviewCwds: string[] = [];
    const base = makeFakeSdk();
    const sdk: SdkQueryFactory = {
      query(request) {
        if (request.prompt.startsWith('Review goal')) {
          reviewCount += 1;
          reviewCwds.push(request.cwd ?? '');
          assert.match(request.prompt, /Branch under review: factory\/f1\/g1-readme-line-t1/);
          const draft =
            reviewCount === 1
              ? { verdict: 'changes', findings: [{ summary: '한 줄을 더 다듬어라' }], assumptions: [] }
              : REVIEW_DRAFT;
          return fakeHandle([
            { type: 'system', subtype: 'init', session_id: `fake-review-${reviewCount}` },
            { type: 'tool_use', tool_name: 'submit_review', input: draft },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: `fake-review-${reviewCount}` },
          ]);
        }
        return base.query(request);
      },
    };
    const deps = makeDeps(repoRoot, workRoot, sdk, () => true, ghCalls);
    await runLoop(db, deps);
    await runLoop(db, deps);
    await runLoop(db, deps);
    assert.equal(goalStatus(db), 'ready_to_merge');
    assert.equal(reviewCount, 2);
    const fix = db
      .prepare(`SELECT status, branch, worktree_path, contract FROM tasks WHERE goal_id = 1 AND kind = 'fix'`)
      .get() as { status: string; branch: string; worktree_path: string; contract: string };
    assert.equal(fix.status, 'done');
    assert.equal(fix.branch, 'factory/f1/g1-readme-line-t1');
    assert.match(fix.contract, /한 줄을 더 다듬어라/);
    assert.ok(reviewCwds.every((cwd) => cwd === path.join(workRoot, fix.worktree_path)));
    const originLog = execFileSync('git', [
      '-C',
      origin,
      'log',
      '--oneline',
      'factory/f1/g1-readme-line-t1',
    ]).toString();
    assert.equal((originLog.match(/README 한 줄 수정/g) ?? []).length, 2);
    assert.equal(ghCalls.length, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('구현 세션이 커밋하지 않으면 데몬이 대신 커밋한다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    const base = makeFakeSdk();
    const sdk: SdkQueryFactory = {
      query(request) {
        if (request.prompt.startsWith('implement task')) {
          fs.appendFileSync(path.join(request.cwd ?? '', 'README.md'), '한 줄 추가: 커밋 안 함.\n');
          return fakeHandle([
            { type: 'system', subtype: 'init', session_id: 'fake-impl-nocommit' },
            { type: 'result', subtype: 'success', total_cost_usd: 0.02, session_id: 'fake-impl-nocommit' },
          ]);
        }
        return base.query(request);
      },
    };
    const ghCalls: string[][] = [];
    const deps = makeDeps(repoRoot, workRoot, sdk, () => true, ghCalls);
    await runLoop(db, deps);
    assert.notEqual(goalStatus(db), 'waiting_human');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('마스터 사전판단: 예산으로 막힌 시도는 기록으로 남지 않아 다음 루프에서 재시도된다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db, 0);
    db.prepare(`UPDATE goals SET status = 'waiting_human', factory_id = 'f1' WHERE id = 1`).run();
    db.prepare(
      `INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'))`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved')`,
    ).run();
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path)
       VALUES (1, 1, 'core', 'implement', 'core', '{}', '[]', 'done', 'factory/f1/g1-core', 'worktrees/f1-g1-t1')`,
    ).run();
    db.prepare(
      `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (1, 'pr', 'https://github.com/practice/repo/pull/2', 't')`,
    ).run();
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'question', '리뷰 세션이 실패했습니다.')`,
    ).run();
    let masterCalls = 0;
    const sdk: SdkQueryFactory = {
      query(request) {
        if (request.prompt.includes('Work stalled')) {
          masterCalls += 1;
          return fakeHandle([
            { type: 'system', subtype: 'init', session_id: 'fake-master-1' },
            {
              type: 'tool_use',
              tool_name: 'master_decision',
              input: { action: 'retry', instruction: 'submit_review 판정을 반드시 제출하세요' },
            },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-master-1' },
          ]);
        }
        if (request.prompt.startsWith('Review goal')) {
          assert.match(request.prompt, /submit_review 판정을 반드시 제출하세요/);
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
    const deps = makeDeps(dir, dir, sdk);
    await runLoop(db, deps);
    assert.equal(masterCalls, 0);
    assert.equal(goalStatus(db), 'waiting_human');
    const triageEvents = db
      .prepare(`SELECT COUNT(*) AS c FROM events WHERE goal_id = 1 AND kind = 'master_triage'`)
      .get() as { c: number };
    assert.equal(triageEvents.c, 0);
    db.prepare(`UPDATE factories SET daily_budget_usd = 10 WHERE id = 'f1'`).run();
    await runLoop(db, deps);
    assert.equal(masterCalls, 1);
    assert.equal(goalStatus(db), 'ready_to_merge');
    const mergeRequest = db
      .prepare(
        `SELECT prompt FROM human_requests WHERE goal_id = 1 AND kind = 'merge_ready' AND status = 'open'`,
      )
      .get() as { prompt: string };
    assert.match(mergeRequest.prompt, /https:\/\/github\.com\/practice\/repo\/pull\/2/);
    assert.match(mergeRequest.prompt, /GitHub에서 PR을 merge/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('마스터 사전판단: 최근 1시간 자동 재시도가 3번이면 사람 카드로 남긴다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    db.prepare(`UPDATE goals SET status = 'waiting_human', factory_id = 'f1' WHERE id = 1`).run();
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'question', '리뷰 세션이 실패했습니다.')`,
    ).run();
    for (const requestId of [101, 102, 103]) {
      db.prepare(
        `INSERT INTO events (actor_type, factory_id, goal_id, kind, message) VALUES ('daemon', 'f1', 1, 'master_triage', ?)`,
      ).run(`request ${requestId}: retry`);
    }
    let masterCalls = 0;
    const sdk: SdkQueryFactory = {
      query() {
        masterCalls += 1;
        return fakeHandle([
          { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-other' },
        ]);
      },
    };
    await runLoop(db, makeDeps(dir, dir, sdk));
    assert.equal(masterCalls, 0);
    assert.equal(goalStatus(db), 'waiting_human');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('리뷰 수정 상한: 카드에 지적이 남고 마스터가 자동 재시도하지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    db.prepare(
      `UPDATE goals SET status = 'reviewing', factory_id = 'f1', fix_rounds = 2 WHERE id = 1`,
    ).run();
    db.prepare(
      `INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'))`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved')`,
    ).run();
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path)
       VALUES (1, 1, 'core', 'implement', 'core', '{}', '[]', 'done', 'factory/f1/g1-core', 'worktrees/f1-g1-t1')`,
    ).run();
    let masterCalls = 0;
    const sdk: SdkQueryFactory = {
      query(request) {
        if (request.prompt.includes('Work stalled')) masterCalls += 1;
        if (request.prompt.startsWith('Review goal')) {
          return fakeHandle([
            { type: 'system', subtype: 'init', session_id: 'fake-review-1' },
            {
              type: 'tool_use',
              tool_name: 'submit_review',
              input: { verdict: 'changes', findings: [{ summary: '점수 표시가 틀렸다' }], assumptions: [] },
            },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-review-1' },
          ]);
        }
        return fakeHandle([
          { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-other' },
        ]);
      },
    };
    const deps = makeDeps(dir, dir, sdk);
    await runLoop(db, deps);
    assert.equal(goalStatus(db), 'waiting_human');
    const request = db
      .prepare(
        `SELECT prompt FROM human_requests WHERE goal_id = 1 AND kind = 'question' AND status = 'open'`,
      )
      .get() as { prompt: string };
    assert.match(request.prompt, /리뷰 수정 라운드 상한에 닿았습니다/);
    assert.match(request.prompt, /점수 표시가 틀렸다/);
    await runLoop(db, deps);
    assert.equal(masterCalls, 0);
    assert.equal(goalStatus(db), 'waiting_human');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('수정 push 실패: 수정 태스크가 failed로 남아 재시작이 수정 단계로 간다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    const ghCalls: string[][] = [];
    let reviewCount = 0;
    const base = makeFakeSdk();
    const sdk: SdkQueryFactory = {
      query(request) {
        if (request.prompt.startsWith('Review goal')) {
          reviewCount += 1;
          const draft =
            reviewCount === 1
              ? { verdict: 'changes', findings: [{ summary: '한 줄을 더 다듬어라' }], assumptions: [] }
              : REVIEW_DRAFT;
          return fakeHandle([
            { type: 'system', subtype: 'init', session_id: `fake-review-${reviewCount}` },
            { type: 'tool_use', tool_name: 'submit_review', input: draft },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: `fake-review-${reviewCount}` },
          ]);
        }
        return base.query(request);
      },
    };
    const deps = makeDeps(repoRoot, workRoot, sdk, () => true, ghCalls);
    let pushCount = 0;
    const recording = deps.executeGit;
    deps.executeGit = (argv) => {
      if (argv.includes('push')) {
        pushCount += 1;
        if (pushCount === 2) throw new Error('push rejected');
      }
      recording?.(argv);
    };
    await runLoop(db, deps);
    await runLoop(db, deps);
    assert.equal(goalStatus(db), 'waiting_human');
    const fix = db
      .prepare(`SELECT status FROM tasks WHERE goal_id = 1 AND kind = 'fix'`)
      .get() as { status: string };
    assert.equal(fix.status, 'failed');
    const goal = getGoal(db, 1);
    assert.ok(goal);
    assert.equal(deriveRetryTarget(db, goal, {}), 'fixing');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('재시작: 세션 id 없이 중단된 run이 동시성 캡을 영원히 막지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    db.prepare(`UPDATE goals SET status = 'reviewing', factory_id = 'f1' WHERE id = 1`).run();
    db.prepare(
      `INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'))`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved')`,
    ).run();
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path)
       VALUES (1, 1, 'core', 'implement', 'core', '{}', '[]', 'done', 'factory/f1/g1-core', 'worktrees/f1-g1-t1')`,
    ).run();
    db.prepare(
      `INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (1, 'review', 'f1', 'start')`,
    ).run();
    const sdk: SdkQueryFactory = {
      query(request) {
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
    await runLoop(db, makeDeps(dir, dir, sdk));
    assert.equal(goalStatus(db), 'ready_to_merge');
    const openRuns = db
      .prepare(`SELECT COUNT(*) AS c FROM runs WHERE ended_at IS NULL`)
      .get() as { c: number };
    assert.equal(openRuns.c, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('업데이트 뒤 남은 워크트리 카드: 데몬이 새 경로로 자동 복구해 개입함에서 사라진다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-loop-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    seedDb(db);
    const { repoRoot, workRoot } = makePracticeRepo(dir);
    db.prepare(`UPDATE goals SET status = 'waiting_human', factory_id = 'f1' WHERE id = 1`).run();
    db.prepare(
      `INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'))`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved')`,
    ).run();
    const contract = PLAN_DRAFT.tasks[0]?.contract;
    db.prepare(
      `INSERT INTO tasks (id, goal_id, plan_id, key, kind, title, contract, depends_on, status)
       VALUES (1, 1, 1, 'readme-line', 'implement', 'README 한 줄 추가', ?, '[]', 'failed')`,
    ).run(JSON.stringify(contract));
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'question', ?)`,
    ).run('작업 공간(worktree)을 만들지 못했습니다. 레포 상태를 확인하고 다시 시작하세요.\n원인: already exists');
    const orphan = path.join(workRoot, 'worktrees/f1-g1-t1');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'leftover.txt'), 'keep me\n');
    await runLoop(db, makeDeps(repoRoot, workRoot, makeFakeSdk()));
    const openQuestions = db
      .prepare(`SELECT COUNT(*) AS c FROM human_requests WHERE goal_id = 1 AND kind = 'question' AND status = 'open'`)
      .get() as { c: number };
    assert.equal(openQuestions.c, 0);
    assert.equal(goalStatus(db), 'ready_to_merge');
    const task = db
      .prepare(`SELECT status, worktree_path FROM tasks WHERE id = 1`)
      .get() as { status: string; worktree_path: string };
    assert.equal(task.status, 'done');
    assert.notEqual(task.worktree_path, 'worktrees/f1-g1-t1');
    assert.match(fs.readFileSync(path.join(workRoot, task.worktree_path, 'README.md'), 'utf-8'), /한 줄 추가/);
    assert.equal(fs.readFileSync(path.join(orphan, 'leftover.txt'), 'utf-8'), 'keep me\n');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
