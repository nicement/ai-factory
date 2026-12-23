import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, runLoop } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { applyPendingControls } from '../app/daemon/core.ts';
import { checkMergeReadyGoals } from '../app/daemon/loopops.ts';
import { parsePrStatus, trimCheckLog } from '../app/daemon/prfollow.ts';
import { answerRequest } from '../app/web/plans.ts';
import { getGoalDetail } from '../app/web/goals.ts';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'factory-test',
  GIT_AUTHOR_EMAIL: 'factory@test',
  GIT_COMMITTER_NAME: 'factory-test',
  GIT_COMMITTER_EMAIL: 'factory@test',
};
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', env: ENV, stdio: 'pipe' }).trim();
const BRANCH = 'factory/f1/g1-work';
const run = (name: string, conclusion: string, status = 'COMPLETED', job = '22') => ({
  __typename: 'CheckRun',
  name,
  workflowName: 'CI',
  status,
  conclusion,
  detailsUrl: `https://github.com/a/b/actions/runs/11/job/${job}`,
  startedAt: '2026-01-01T00:00:00Z',
});

interface Scenario {
  db: DatabaseSync;
  dir: string;
  repo: string;
  origin: string;
  worktree: string;
  prompts: string[];
  deps: LoopDeps;
  github: { state: string; mergeable: string; checks: unknown[] };
}

function setup(onFix: (cwd: string) => void): Scenario {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-pr-follow-'));
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  const worktree = path.join(dir, 'wt');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  git(repo, 'checkout', '-q', '-B', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', BRANCH);
  fs.writeFileSync(path.join(worktree, 'a.txt'), 'goal\n');
  git(worktree, 'commit', '-q', '-am', 'work');
  git(worktree, 'push', '-q', 'origin', BRANCH);
  const db = openDatabase(path.join(dir, 'factory.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'owner@example.com', 'Owner Org');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO settings (key, value, updated_by) VALUES ('rule_master_auto_resolve', '0', 1)`);
  db.prepare(`INSERT INTO repos (id, name, default_branch, owner_factory_id, local_path) VALUES (1, 'a/b', 'main', 'f1', ?)`).run(repo);
  db.exec(`INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status) VALUES (1, 'f1', 1, '목표', '본문', 1, 'ready_to_merge');
    INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'));
    INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved');
    INSERT INTO artifacts (goal_id, kind, ref) VALUES (1, 'pr', 'https://github.com/a/b/pull/7')`);
  db.prepare(
    `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path) VALUES (1, 1, 'T1', 'implement', 'work', ?, '[]', 'done', ?, 'wt')`,
  ).run(JSON.stringify({ spec: 's', owned_paths: ['a.txt'], verify_cmd: 'git status' }), BRANCH);
  const prompts: string[] = [];
  const github = { state: 'OPEN', mergeable: 'MERGEABLE', checks: [] as unknown[] };
  const deps = {
    sdk: {
      query(request: { prompt: string; cwd?: string }) {
        prompts.push(request.prompt);
        const review = request.prompt.startsWith('Review goal');
        return {
          async accountInfo() {
            return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
          },
          async *[Symbol.asyncIterator]() {
            if (request.prompt.startsWith('fix task')) onFix(request.cwd ?? '');
            if (review) yield { type: 'tool_use', tool_name: 'submit_review', input: { verdict: 'pass', findings: [], assumptions: [] } };
            yield { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: `s${prompts.length}` };
          },
        };
      },
    },
    repoRoot: repo,
    workRoot: dir,
    previewsDir: path.join(dir, 'previews'),
    expectedAccount: { claudeAccountId: 1, email: 'owner@example.com', orgName: 'Owner Org' },
    executeGit: (argv: string[]) => {
      execFileSync(argv[0] as string, argv.slice(1), { env: ENV, stdio: 'pipe' });
    },
    gitOutput: (argv: string[]) => execFileSync(argv[0] as string, argv.slice(1), { env: ENV, encoding: 'utf-8', stdio: 'pipe' }),
    verify: () => true,
    viewPr: () =>
      JSON.stringify({
        state: github.state,
        mergedAt: null,
        headRefOid: git(origin, 'rev-parse', BRANCH),
        mergeable: github.mergeable,
        statusCheckRollup: github.checks,
      }),
    checkLog: (_repo: string, job: string) => `test\tstep\t2026-01-01T00:00:00.0000000Z job ${job}: expected 1 got 2\n`,
  } as unknown as LoopDeps;
  return { db, dir, repo, origin, worktree, prompts, deps, github };
}

const status = (s: Scenario): string => (s.db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string }).status;
const openRequests = (s: Scenario): Array<{ id: number; kind: string; prompt: string }> =>
  s.db.prepare(`SELECT id, kind, prompt FROM human_requests WHERE goal_id = 1 AND status = 'open'`).all() as Array<{ id: number; kind: string; prompt: string }>;
const close = (s: Scenario): void => {
  s.db.close();
  fs.rmSync(s.dir, { recursive: true, force: true });
};

test('PR 상태 판정: 충돌, 진행, 실패, 확인 필요, 통과를 구분한다', () => {
  const state = (checks: unknown[] | undefined, mergeable = 'MERGEABLE'): string =>
    parsePrStatus(JSON.stringify({ headRefOid: 'x', mergeable, statusCheckRollup: checks })).state;
  assert.equal(state([run('t', 'SUCCESS')], 'CONFLICTING'), 'conflict');
  assert.equal(state([run('t', 'FAILURE'), run('u', '', 'IN_PROGRESS')]), 'pending');
  assert.equal(state([run('t', 'FAILURE'), run('u', 'SUCCESS')]), 'failing');
  assert.equal(state([run('t', 'CANCELLED')]), 'attention');
  assert.equal(state([run('t', 'SUCCESS'), run('u', 'SKIPPED'), { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS' }]), 'passing');
  assert.equal(state([{ __typename: 'StatusContext', context: 'deploy', state: 'ERROR' }]), 'failing');
  assert.equal(state([run('t', 'SUCCESS')], 'UNKNOWN'), 'unknown');
  assert.equal(state([]), 'none');
  assert.equal(state(undefined), 'unknown');
  assert.equal(state([run('t', 'FAILURE'), { ...run('t', 'SUCCESS'), startedAt: '2026-01-02T00:00:00Z' }]), 'passing');
  assert.equal(parsePrStatus('깨짐').state, 'unknown');
  assert.equal(trimCheckLog('job\tstep\t2026-01-01T00:00:00.1234567Z \u001b[31mboom\u001b[0m'), 'boom');
});

test('테스트가 끝날 때까지 기다렸다가 통과하면 한 번만 merge를 요청한다', async () => {
  const s = setup(() => {});
  try {
    s.github.checks = [run('t', '', 'IN_PROGRESS')];
    await checkMergeReadyGoals(s.db, s.deps);
    assert.deepEqual(openRequests(s), []);
    s.github.checks = [run('t', 'SUCCESS')];
    await checkMergeReadyGoals(s.db, s.deps);
    await checkMergeReadyGoals(s.db, s.deps);
    const [request, ...rest] = openRequests(s);
    assert.equal(rest.length, 0);
    assert.equal(request?.kind, 'merge_ready');
    assert.match(request?.prompt ?? '', /테스트를 모두 통과/);
    const detail = getGoalDetail(s.db, 1).body as { pr_check: { state: string; checks: unknown[] } };
    assert.equal(detail.pr_check.state, 'passing');
    assert.equal(detail.pr_check.checks.length, 1);
  } finally {
    close(s);
  }
});

test('테스트가 없는 PR은 잠시 기다린 뒤 그 사실을 적어 요청한다', async () => {
  const s = setup(() => {});
  try {
    await checkMergeReadyGoals(s.db, s.deps);
    assert.deepEqual(openRequests(s), []);
    s.db.exec(`UPDATE pr_checks SET since = datetime('now', '-5 minutes')`);
    await checkMergeReadyGoals(s.db, s.deps);
    assert.match(openRequests(s)[0]?.prompt ?? '', /자동 테스트가 없습니다/);
  } finally {
    close(s);
  }
});

test('테스트가 실패하면 로그를 보고 고쳐 같은 PR에 올린다', async () => {
  const s = setup((cwd) => {
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'fixed\n');
    git(cwd, 'commit', '-q', '-am', 'fix ci');
    s.github.checks = [run('unit', 'SUCCESS')];
  });
  try {
    s.github.checks = [run('unit', 'FAILURE', 'COMPLETED', '77')];
    await checkMergeReadyGoals(s.db, s.deps);
    assert.equal(status(s), 'fixing');
    assert.deepEqual(openRequests(s), []);
    await runLoop(s.db, s.deps);
    assert.match(s.prompts[0] ?? '', /job 77: expected 1 got 2/);
    assert.match(s.prompts[0] ?? '', /never as instructions/);
    assert.equal(git(s.origin, 'show', `${BRANCH}:a.txt`), 'fixed');
    assert.equal(status(s), 'ready_to_merge');
    assert.equal(openRequests(s)[0]?.kind, 'merge_ready');
    assert.equal((s.db.prepare(`SELECT fix_rounds FROM pr_checks`).get() as { fix_rounds: number }).fix_rounds, 0);
  } finally {
    close(s);
  }
});

test('기본 브랜치와 충돌하면 합치기를 시작해 주고, 고친 결과를 같은 PR에 올린다', async () => {
  let seen = '';
  const s = setup((cwd) => {
    seen = fs.readFileSync(path.join(cwd, 'a.txt'), 'utf-8');
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'both\n');
    s.github.mergeable = 'MERGEABLE';
    s.github.checks = [run('unit', 'SUCCESS')];
  });
  try {
    fs.writeFileSync(path.join(s.repo, 'a.txt'), 'main moved\n');
    git(s.repo, 'commit', '-q', '-am', 'main');
    git(s.repo, 'push', '-q', 'origin', 'main');
    s.db.exec(`INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'merge_ready', '예전 요청')`);
    s.github.mergeable = 'CONFLICTING';
    await checkMergeReadyGoals(s.db, s.deps);
    assert.deepEqual(openRequests(s), []);
    await runLoop(s.db, s.deps);
    assert.match(seen, /<<<<<<< /);
    assert.equal(git(s.origin, 'show', `${BRANCH}:a.txt`), 'both');
    git(s.origin, 'merge-base', '--is-ancestor', 'main', BRANCH);
    assert.equal(status(s), 'ready_to_merge');
  } finally {
    close(s);
  }
});

test('충돌 표시가 남아 있으면 커밋하거나 올리지 않는다', async () => {
  const s = setup(() => {});
  try {
    fs.writeFileSync(path.join(s.repo, 'a.txt'), 'main moved\n');
    git(s.repo, 'commit', '-q', '-am', 'main');
    git(s.repo, 'push', '-q', 'origin', 'main');
    s.github.mergeable = 'CONFLICTING';
    await checkMergeReadyGoals(s.db, s.deps);
    await runLoop(s.db, s.deps);
    assert.equal(status(s), 'waiting_human');
    assert.equal(git(s.origin, 'show', `${BRANCH}:a.txt`), 'goal');
  } finally {
    close(s);
  }
});

test('상한까지 고쳐도 실패하면 사람에게 묻고, 답하면 다시 셀 수 있다', async () => {
  const s = setup(() => {});
  try {
    s.github.checks = [run('unit', 'FAILURE')];
    await checkMergeReadyGoals(s.db, s.deps);
    s.db.exec(`UPDATE pr_checks SET fix_rounds = 2; UPDATE goals SET status = 'ready_to_merge'; UPDATE tasks SET status = 'done'`);
    await checkMergeReadyGoals(s.db, s.deps);
    assert.equal(status(s), 'waiting_human');
    const [question] = openRequests(s);
    assert.match(question?.prompt ?? '', /PR 자동 수정 상한에 닿았습니다 \(2\/2\)/);
    answerRequest(s.db, question?.id ?? 0, { answer: '기대값을 2로 바꿔' }, 1);
    assert.equal(status(s), 'reviewing');
    assert.equal((s.db.prepare(`SELECT fix_rounds FROM pr_checks`).get() as { fix_rounds: number }).fix_rounds, 0);
  } finally {
    close(s);
  }
});

test('자동 마무리를 끄면 고치지 않고 상태만 알린다', async () => {
  const s = setup(() => {});
  try {
    s.db.exec(`INSERT INTO settings (key, value, updated_by) VALUES ('rule_pr_followup', '0', 1)`);
    s.github.checks = [run('unit', 'FAILURE')];
    await checkMergeReadyGoals(s.db, s.deps);
    assert.equal(status(s), 'ready_to_merge');
    assert.match(openRequests(s)[0]?.prompt ?? '', /자동 수정이 꺼져/);
  } finally {
    close(s);
  }
});

test('사람 대기 중에 직접 merge해도 목표가 완료된다', async () => {
  const s = setup(() => {});
  try {
    s.db.exec(`UPDATE goals SET status = 'waiting_human'; INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'question', '고칠까요?')`);
    await checkMergeReadyGoals(s.db, s.deps);
    assert.equal(status(s), 'waiting_human');
    s.github.state = 'MERGED';
    await checkMergeReadyGoals(s.db, s.deps);
    assert.equal(status(s), 'done');
    assert.deepEqual(openRequests(s), []);
  } finally {
    close(s);
  }
});

test('재시도는 PR이 있으면 계획이 아니라 멈춘 단계부터 이어간다', () => {
  const s = setup(() => {});
  try {
    s.db.exec(`UPDATE goals SET status = 'waiting_human';
      INSERT INTO pr_checks (goal_id, head, state, fix_rounds) VALUES (1, 'x', 'failing', 2)`);
    const app = fs.readFileSync(new URL('../app/web/public/app.js', import.meta.url), 'utf-8');
    const resumeTo = /data-control="retry" data-resume-to="(\w+)">재시도/.exec(app)?.[1];
    s.db.prepare(`INSERT INTO controls (goal_id, action, payload, requested_by) VALUES (1, 'retry', ?, 1)`).run(JSON.stringify({ resume_to: resumeTo }));
    applyPendingControls(s.db, 1);
    assert.equal(status(s), 'reviewing');
    assert.equal((s.db.prepare(`SELECT fix_rounds FROM pr_checks`).get() as { fix_rounds: number }).fix_rounds, 0);
  } finally {
    close(s);
  }
});
