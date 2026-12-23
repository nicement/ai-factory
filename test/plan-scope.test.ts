import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { getGoal, runTaskStage } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import {
  filesOutsideScope,
  isLowRiskPlan,
  ownsPath,
  validatePlanSubmission,
  weakVerifyReason,
} from '../app/daemon/tools.ts';
import type { PlanSubmissionDraft } from '../app/daemon/tools.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};

function plan(ownedPaths: string[], extra: Partial<{ kind: string; verify: string; deliverable: string }> = {}): PlanSubmissionDraft {
  return {
    deliverable: extra.deliverable ?? 'code',
    summary: 's',
    tasks: [
      {
        key: 'A',
        kind: extra.kind ?? 'implement',
        title: 't',
        depends_on: [],
        contract: {
          spec: 's', acceptance: 'a', scope_in: ['x'], scope_out: ['y'], owned_paths: ownedPaths,
          defaults: ['d'], verify_cmd: extra.verify ?? 'npm test', topics: ['t'],
        },
      },
    ],
  };
}

test('저위험 자동 승인: 평범한 파일 하나일 때만 된다', () => {
  for (const file of ['README.md', 'src/a.ts', './docs/guide.md']) assert.equal(isLowRiskPlan(plan([file])), true, file);
  const waits = [
    'src/', 'src', '.', '**/*.ts', 'src/*.ts', '../a.ts', '/etc/a.conf', 'package.json', '.github/workflows/ci.yml',
    '.env', 'db/migrations/001.sql', 'scripts/run.sh', 'Dockerfile',
  ];
  for (const file of waits) assert.equal(isLowRiskPlan(plan([file])), false, file);
  assert.equal(isLowRiskPlan(plan(['src/a.ts', 'src/b.ts'])), false);
  assert.equal(isLowRiskPlan(plan(['src/v1.0']), () => true), false);
  assert.equal(isLowRiskPlan({ summary: 's', tasks: [] }), false);
});

test('verify_cmd: 결과와 상관없이 통과하는 명령은 거부한다', () => {
  for (const cmd of ['ls', 'ls src', 'cat a.ts', 'git status', 'git diff --stat', 'git log', 'grep "" a.ts', 'grep . a.ts', 'grep foo']) {
    assert.ok(weakVerifyReason(cmd, 'code'), cmd);
  }
  for (const cmd of ['npm test', 'node --test test/a.test.ts', 'grep -q "한 줄" README.md']) {
    assert.equal(weakVerifyReason(cmd, 'code'), null, cmd);
  }
  assert.equal(weakVerifyReason('ls docs/report.md', 'report'), null);
  assert.ok(weakVerifyReason('ls', 'report'));
  assert.match(validatePlanSubmission(plan(['src/a.ts'], { verify: 'ls' })).join('\n'), /does not prove the result/);
});

test('계획 검증: 실행되지 않는 작업 종류와 순서를 거부하고 겹치는 폴더를 찾는다', () => {
  assert.match(validatePlanSubmission(plan(['src/a.ts'], { kind: 'review' })).join('\n'), /implement\|verify/);
  const first = plan(['src']).tasks?.[0];
  const second = plan(['src/a.ts']).tasks?.[0];
  assert.ok(first && second);
  const overlap = validatePlanSubmission({ summary: 's', tasks: [first, { ...second, key: 'B' }] });
  assert.match(overlap.join('\n'), /owned_paths overlap/);
  const order = validatePlanSubmission({
    summary: 's',
    tasks: [{ ...first, kind: 'verify' }, { ...second, key: 'B', depends_on: ['A'] }],
  });
  assert.match(order.join('\n'), /cannot depend on verify task A/);
});

test('소유 경로: 파일, 폴더, 글롭, 잠금 파일을 구분한다', () => {
  assert.equal(ownsPath('src', 'src/a/b.ts'), true);
  assert.equal(ownsPath('src/', 'src2/a.ts'), false);
  assert.equal(ownsPath('./src/a.ts', 'src/a.ts'), true);
  assert.equal(ownsPath('src/**/*.ts', 'src/x/a.ts'), true);
  assert.equal(ownsPath('package.json', 'package-lock.json'), true);
  assert.deepEqual(filesOutsideScope(['src/a.ts', 'README.md'], ['src']), ['README.md']);
});

function scopeSetup(mode: string | null): { db: DatabaseSync; dir: string; deps: LoopDeps } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-scope-test-'));
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf-8', env: GIT_ENV, stdio: 'pipe' });
  git('init', '--bare', '-q', '-b', 'main', origin);
  git('clone', '-q', origin, repo);
  git('-C', repo, 'checkout', '-q', '-B', 'main');
  fs.writeFileSync(path.join(repo, 'a.md'), 'a\n');
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-q', '-m', 'init');
  git('-C', repo, 'push', '-q', '-u', 'origin', 'main');
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'o@e', 'Org');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main');
    INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'running', 'f1');
    INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'));
    INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved');`);
  if (mode) db.prepare(`INSERT INTO settings (key, value) VALUES ('rule_gate_mode', ?)`).run(mode);
  const add = db.prepare(
    `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status) VALUES (1, 1, ?, 'implement', ?, ?, ?, 'todo')`,
  );
  add.run('A', 'A', JSON.stringify({ verify_cmd: 'npm test', owned_paths: ['a.md'] }), '[]');
  add.run('B', 'B', JSON.stringify({ verify_cmd: 'npm test', owned_paths: ['b.md'] }), '["A"]');
  const deps: LoopDeps = {
    sdk: {
      query(request) {
        const cwd = request.cwd ?? '';
        const taskB = request.prompt.startsWith('implement task B');
        fs.appendFileSync(path.join(cwd, taskB ? 'b.md' : 'a.md'), 'changed\n');
        if (taskB) fs.writeFileSync(path.join(cwd, '한글 파일.md'), 'extra\n');
        return {
          accountInfo: async () => ({ email: 'o@e', organization: 'Org' }),
          async *[Symbol.asyncIterator]() {
            yield { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: `s-${taskB}` };
          },
        };
      },
    },
    repoRoot: repo,
    workRoot: path.join(dir, 'work'),
    expectedAccount: { email: 'o@e', orgName: 'Org', claudeAccountId: 1 },
    executeGit: (argv) => void execFileSync(argv[0] as string, argv.slice(1), { stdio: 'pipe', env: GIT_ENV }),
    gitOutput: (argv) => execFileSync(argv[0] as string, argv.slice(1), { encoding: 'utf-8', env: GIT_ENV, stdio: 'pipe' }),
    verify: () => true,
  };
  return { db, dir, deps };
}

test('범위 검사: 계획에 없는 파일을 바꾸면 멈추고, 선행 작업의 변경은 문제 삼지 않는다', async () => {
  const t = scopeSetup(null);
  try {
    const goal = getGoal(t.db, 1);
    assert.ok(goal);
    assert.equal((await runTaskStage(t.db, t.deps, goal, 'implement')).ok, false);
    const tasks = t.db.prepare(`SELECT key, status FROM tasks ORDER BY id`).all() as Array<{ key: string; status: string }>;
    assert.deepEqual(tasks.map((task) => task.status), ['done', 'failed']);
    assert.equal(getGoal(t.db, 1)?.status, 'waiting_human');
    const card = t.db.prepare(`SELECT id, prompt FROM human_requests WHERE status = 'open'`).get() as { id: number; prompt: string };
    assert.match(card.prompt, /- 한글 파일\.md/);
    assert.doesNotMatch(card.prompt, /- [ab]\.md/);
    t.db.prepare(`UPDATE human_requests SET status = 'answered', answer = '범위 허용', answered_by = 1 WHERE id = ?`).run(card.id);
    t.db.exec(`UPDATE tasks SET status = 'todo', attempts = 0 WHERE key = 'B'; UPDATE goals SET status = 'running';`);
    const again = getGoal(t.db, 1);
    assert.ok(again);
    assert.equal((await runTaskStage(t.db, t.deps, again, 'implement')).ok, true);
  } finally {
    t.db.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('범위 검사: 관찰은 기록만 하고 끔은 검사하지 않는다', async () => {
  for (const [mode, events] of [['observe', 1], ['off', 0]] as const) {
    const t = scopeSetup(mode);
    try {
      const goal = getGoal(t.db, 1);
      assert.ok(goal);
      assert.equal((await runTaskStage(t.db, t.deps, goal, 'implement')).ok, true);
      const row = t.db.prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'scope'`).get() as { c: number };
      assert.equal(row.c, events, mode);
    } finally {
      t.db.close();
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  }
});
