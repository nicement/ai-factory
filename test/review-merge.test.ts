import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { runLoop } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { answerRequest } from '../app/web/plans.ts';
import { ensureModuleBoundary } from '../app/daemon/git.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'factory-test',
  GIT_AUTHOR_EMAIL: 'factory@test',
  GIT_COMMITTER_NAME: 'factory-test',
  GIT_COMMITTER_EMAIL: 'factory@test',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf-8' });
}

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

interface Scenario {
  dir: string;
  origin: string;
  repo: string;
  db: ReturnType<typeof openDatabase>;
  requestId: number;
  reviewCalls: () => number;
  deps: LoopDeps;
}

function makeScenario(options: { conflict?: boolean; reviewVerdicts: string[] }): Scenario {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-review-merge-'));
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  execFileSync('git', ['init', '--bare', '-q', origin]);
  execFileSync('git', ['clone', '-q', origin, repo]);
  git(repo, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# snake\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(repo, 'branch', 'factory/f1/g3-core');
  git(repo, 'worktree', 'add', '-q', path.join(dir, 'wt-core'), 'factory/f1/g3-core');
  fs.writeFileSync(path.join(dir, 'wt-core', 'snake-core.js'), 'export const core = 1;\n');
  if (options.conflict) {
    fs.writeFileSync(path.join(dir, 'wt-core', 'index.html'), 'core version\n');
  }
  git(path.join(dir, 'wt-core'), 'add', '.');
  git(path.join(dir, 'wt-core'), 'commit', '-q', '-m', 'core');
  git(path.join(dir, 'wt-core'), 'push', '-q', 'origin', 'factory/f1/g3-core');
  git(repo, 'branch', 'factory/f1/g3-ui', 'main');
  git(repo, 'worktree', 'add', '-q', path.join(dir, 'wt-ui'), 'factory/f1/g3-ui');
  fs.writeFileSync(path.join(dir, 'wt-ui', 'index.html'), 'ui version\n');
  fs.writeFileSync(path.join(dir, 'wt-ui', 'game.js'), 'game\n');
  fs.writeFileSync(path.join(dir, 'wt-ui', 'style.css'), 'css\n');
  git(path.join(dir, 'wt-ui'), 'add', '.');
  git(path.join(dir, 'wt-ui'), 'commit', '-q', '-m', 'ui');

  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
     VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(
    `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'factory 1', 1, 10)`,
  ).run();
  db.prepare(
    `INSERT INTO repos (id, name, default_branch, owner_factory_id, local_path)
     VALUES (1, 'practice/snake', 'main', 'f1', ?)`,
  ).run(repo);
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id, fix_rounds)
     VALUES (3, 1, '테스트', '스네이크 게임 html', 1, 'waiting_human', 'f1', 4)`,
  ).run();
  db.prepare(
    `INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at)
     VALUES (1, 3, 'planner', 'f1', 'start', datetime('now'))`,
  ).run();
  db.prepare(
    `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status)
     VALUES (1, 3, 1, 's', '{}', 1, 'approved')`,
  ).run();
  const contract = JSON.stringify({
    spec: 'snake',
    acceptance: 'index.html exists',
    scope_in: ['index.html'],
    scope_out: [],
    owned_paths: ['index.html'],
    defaults: [],
    verify_cmd: 'grep -q "ui version" index.html',
    topics: ['snake'],
  });
  const insertTask = db.prepare(
    `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path)
     VALUES (3, 1, ?, ?, ?, ?, '[]', 'done', ?, ?)`,
  );
  insertTask.run('core', 'implement', 'core', contract, 'factory/f1/g3-core', 'wt-core');
  insertTask.run('ui', 'implement', 'ui', contract, 'factory/f1/g3-ui', 'wt-ui');
  insertTask.run('FIX1', 'fix', '리뷰 수정', contract, 'factory/f1/g3-core', 'wt-core');
  db.prepare(
    `INSERT INTO artifacts (goal_id, kind, ref, note)
     VALUES (3, 'pr', 'https://github.com/practice/snake/pull/2', '테스트')`,
  ).run();
  const request = db
    .prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt)
       VALUES (3, 'question', '리뷰 수정 라운드 상한에 닿았습니다 (4/2).')`,
    )
    .run();

  let reviews = 0;
  const sdk: SdkQueryFactory = {
    query(request) {
      if (request.prompt.startsWith('Review goal')) {
        const verdict = options.reviewVerdicts[Math.min(reviews, options.reviewVerdicts.length - 1)];
        reviews += 1;
        const draft =
          verdict === 'pass'
            ? { verdict: 'pass', findings: [], assumptions: [] }
            : { verdict: 'changes', findings: [{ summary: '점수 표시를 고쳐라' }], assumptions: [] };
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: `fake-review-${reviews}` },
          { type: 'tool_use', tool_name: 'submit_review', input: draft },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: `fake-review-${reviews}` },
        ]);
      }
      if (request.prompt.startsWith('fix task')) {
        const cwd = request.cwd ?? '';
        fs.appendFileSync(path.join(cwd, 'game.js'), 'score fix\n');
        git(cwd, 'add', 'game.js');
        git(cwd, 'commit', '-q', '-m', 'score fix');
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-fix-1' },
          { type: 'assistant', text: 'done' },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-fix-1' },
        ]);
      }
      return fakeHandle([
        { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-other' },
      ]);
    },
  };
  const deps: LoopDeps = {
    sdk,
    repoRoot: repo,
    workRoot: dir,
    expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    approvePlan: () => true,
    executeGit: (argv: string[]) => {
      if (argv[0] === 'gh') return;
      execFileSync(argv[0], argv.slice(1), { stdio: 'pipe', env: GIT_ENV });
    },
    gitOutput: (argv: string[]) =>
      execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8', env: GIT_ENV }),
  };
  return {
    dir,
    origin,
    repo,
    db,
    requestId: Number(request.lastInsertRowid),
    reviewCalls: () => reviews,
    deps,
  };
}

function cleanup(scenario: Scenario): void {
  scenario.db.close();
  fs.rmSync(scenario.dir, { recursive: true, force: true });
}

test('사람 대기에서 다시 시작하면 ui 브랜치를 합쳐 push하고 리뷰를 통과한다', async () => {
  const scenario = makeScenario({ reviewVerdicts: ['pass'] });
  try {
    answerRequest(scenario.db, scenario.requestId, { answer: '다시 시작' }, 1);
    await runLoop(scenario.db, scenario.deps);
    const goal = scenario.db
      .prepare(`SELECT status FROM goals WHERE id = 3`)
      .get() as { status: string };
    assert.equal(goal.status, 'ready_to_merge');
    const originFiles = git(scenario.origin, 'ls-tree', '--name-only', 'factory/f1/g3-core');
    for (const file of ['index.html', 'game.js', 'style.css', 'snake-core.js']) {
      assert.match(originFiles, new RegExp(file.replace('.', '\\.')));
    }
  } finally {
    cleanup(scenario);
  }
});

test('사람이 다시 시작하면 수정 라운드가 초기화돼 새 수정 작업이 만들어진다', async () => {
  const scenario = makeScenario({ reviewVerdicts: ['changes', 'pass'] });
  try {
    answerRequest(scenario.db, scenario.requestId, { answer: '다시 시작' }, 1);
    const afterAnswer = scenario.db
      .prepare(`SELECT status, fix_rounds FROM goals WHERE id = 3`)
      .get() as { status: string; fix_rounds: number };
    assert.equal(afterAnswer.status, 'reviewing');
    assert.equal(afterAnswer.fix_rounds, 0);
    let goal = { status: '' };
    for (let i = 0; i < 8 && goal.status !== 'ready_to_merge'; i += 1) {
      await runLoop(scenario.db, scenario.deps);
      goal = scenario.db
        .prepare(`SELECT status FROM goals WHERE id = 3`)
        .get() as { status: string };
    }
    assert.equal(goal.status, 'ready_to_merge');
    const fixKeys = scenario.db
      .prepare(`SELECT key FROM tasks WHERE goal_id = 3 AND kind = 'fix' ORDER BY id`)
      .all() as Array<{ key: string }>;
    assert.deepEqual(
      fixKeys.map((row) => row.key),
      ['FIX1', 'FIX2'],
    );
  } finally {
    cleanup(scenario);
  }
});

test('작업 브랜치 merge가 충돌하면 리뷰 없이 사람 대기로 멈추고 충돌 상태를 남기지 않는다', async () => {
  const scenario = makeScenario({ conflict: true, reviewVerdicts: ['pass'] });
  try {
    answerRequest(scenario.db, scenario.requestId, { answer: '다시 시작' }, 1);
    await runLoop(scenario.db, scenario.deps);
    const goal = scenario.db
      .prepare(`SELECT status FROM goals WHERE id = 3`)
      .get() as { status: string };
    assert.equal(goal.status, 'waiting_human');
    assert.equal(scenario.reviewCalls(), 0);
    const request = scenario.db
      .prepare(
        `SELECT prompt FROM human_requests WHERE goal_id = 3 AND status = 'open' ORDER BY id DESC LIMIT 1`,
      )
      .get() as { prompt: string };
    assert.match(request.prompt, /factory\/f1\/g3-ui를 PR 브랜치 factory\/f1\/g3-core에 합치지 못했습니다/);
    assert.equal(
      fs.existsSync(path.join(scenario.repo, '.git', 'worktrees', 'wt-core', 'MERGE_HEAD')),
      false,
    );
    const originFiles = git(scenario.origin, 'ls-tree', '--name-only', 'factory/f1/g3-core');
    assert.doesNotMatch(originFiles, /game\.js/);
  } finally {
    cleanup(scenario);
  }
});

test('worktree 경계 파일이 ai-factory의 type module 상속을 끊는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-module-boundary-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
    const workRoot = path.join(dir, 'data', 'worktrees');
    ensureModuleBoundary(workRoot);
    const nested = path.join(workRoot, 'worktrees', 'f1-g3-t3');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'core.js'), 'module.exports = { value: 42 };\n');
    fs.writeFileSync(
      path.join(nested, 'check.js'),
      "const core = require('./core.js'); if (core.value !== 42) process.exit(1);\n",
    );
    execFileSync(process.execPath, [path.join(nested, 'check.js')], { stdio: 'pipe' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('원격 PR 브랜치가 갈라져 있으면 리뷰 없이 사람 대기로 멈춘다', async () => {
  const scenario = makeScenario({ reviewVerdicts: ['pass'] });
  try {
    const other = path.join(scenario.dir, 'other');
    execFileSync('git', ['clone', '-q', scenario.origin, other]);
    git(other, 'checkout', '-q', 'factory/f1/g3-core');
    fs.writeFileSync(path.join(other, 'divergent.txt'), 'remote only\n');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'divergent');
    git(other, 'push', '-q', 'origin', 'factory/f1/g3-core');
    answerRequest(scenario.db, scenario.requestId, { answer: '다시 시작' }, 1);
    await runLoop(scenario.db, scenario.deps);
    const goal = scenario.db
      .prepare(`SELECT status FROM goals WHERE id = 3`)
      .get() as { status: string };
    assert.equal(goal.status, 'waiting_human');
    assert.equal(scenario.reviewCalls(), 0);
    const request = scenario.db
      .prepare(
        `SELECT prompt FROM human_requests WHERE goal_id = 3 AND status = 'open' ORDER BY id DESC LIMIT 1`,
      )
      .get() as { prompt: string };
    assert.match(request.prompt, /원격 상태가 로컬과 같은지 확인하지 못했습니다/);
  } finally {
    cleanup(scenario);
  }
});
