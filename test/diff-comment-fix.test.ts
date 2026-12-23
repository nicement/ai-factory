import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { runLoop, getGoal } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'factory-test',
  GIT_AUTHOR_EMAIL: 'factory@test',
  GIT_COMMITTER_NAME: 'factory-test',
  GIT_COMMITTER_EMAIL: 'factory@test',
};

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

function makeFakeSdk(): SdkQueryFactory {
  return {
    query(request) {
      if (request.prompt.includes('The owner left a comment')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-master' },
          {
            type: 'tool_use',
            tool_name: 'master_decision',
            input: { action: 'retry', instruction: 'index.html의 문구를 fixed로 바꿔라' },
          },
          {
            type: 'result',
            subtype: 'success',
            total_cost_usd: 0.01,
            session_id: 'fake-master',
            result: '코멘트대로 고치겠습니다.',
          },
        ]);
      }
      if (request.prompt.startsWith('fix task')) {
        const cwd = request.cwd ?? '';
        fs.writeFileSync(path.join(cwd, 'index.html'), '<p>fixed</p>\n');
        execFileSync('git', ['-C', cwd, 'add', 'index.html']);
        execFileSync('git', ['-C', cwd, 'commit', '-q', '-m', '코멘트 반영'], { env: GIT_ENV });
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-fix' },
          { type: 'assistant', text: 'done' },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-fix' },
        ]);
      }
      if (request.prompt.startsWith('Review goal')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-review' },
          { type: 'tool_use', tool_name: 'submit_review', input: { verdict: 'pass', findings: [], assumptions: [] } },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-review' },
        ]);
      }
      return fakeHandle([
        { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'fake-other' },
      ]);
    },
  };
}

test('diff 코멘트는 수정 작업을 만들어 PR 브랜치에 반영하고 다시 리뷰한다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-diff-comment-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    const origin = path.join(dir, 'practice.git');
    const repoRoot = path.join(dir, 'practice');
    const workRoot = path.join(dir, 'worktrees');
    execFileSync('git', ['init', '--bare', '-q', origin]);
    execFileSync('git', ['clone', '-q', origin, repoRoot]);
    execFileSync('git', ['-C', repoRoot, 'checkout', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repoRoot, 'index.html'), '<p>before</p>\n');
    execFileSync('git', ['-C', repoRoot, 'add', 'index.html']);
    execFileSync('git', ['-C', repoRoot, 'commit', '-q', '-m', 'initial'], { env: GIT_ENV });
    execFileSync('git', ['-C', repoRoot, 'push', '-q', '-u', 'origin', 'main']);
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    fs.mkdirSync(workRoot, { recursive: true });
    const worktree = path.join(workRoot, 'f1-g1-t1');
    execFileSync('git', ['-C', repoRoot, 'worktree', 'add', '-q', '-b', 'factory/f1/g1-goal', worktree, 'main']);
    fs.writeFileSync(path.join(worktree, 'index.html'), '<p>implemented</p>\n');
    execFileSync('git', ['-C', worktree, 'add', 'index.html']);
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-m', '구현'], { env: GIT_ENV });
    execFileSync('git', ['-C', worktree, 'push', '-q', '-u', 'origin', 'factory/f1/g1-goal']);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    db.prepare(
      `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
       VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
    ).run();
    db.prepare(
      `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'factory 1', 1, 10)`,
    ).run();
    db.prepare(
      `INSERT INTO repos (id, name, default_branch, owner_factory_id, local_path) VALUES (1, 'practice/repo', 'main', 'f1', ?)`,
    ).run(repoRoot);
    db.prepare(
      `INSERT INTO goals (id, repo_id, factory_id, title, body, created_by, status)
       VALUES (1, 1, 'f1', '페이지 구현', 'index.html을 구현한다', 1, 'ready_to_merge')`,
    ).run();
    db.prepare(
      `INSERT INTO runs (id, goal_id, role, factory_id, trigger) VALUES (1, 1, 'planner', 'f1', 'start')`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, '구현', '{}', 1, 'approved')`,
    ).run();
    const contract = JSON.stringify({
      spec: 'index.html을 구현한다',
      acceptance: 'fixed 문구가 있다',
      scope_in: ['index.html'],
      scope_out: [],
      owned_paths: ['index.html'],
      defaults: [],
      verify_cmd: 'grep -q fixed index.html',
      topics: [],
    });
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path)
       VALUES (1, 1, 'impl', 'implement', '구현', ?, '[]', 'done', 'factory/f1/g1-goal', 'f1-g1-t1')`,
    ).run(contract);
    db.prepare(
      `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (1, 'pr', 'https://github.com/practice/repo/pull/1', 't')`,
    ).run();
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'merge_ready', 'merge하세요')`,
    ).run();
    db.prepare(
      `INSERT INTO goal_comments (goal_id, author, body) VALUES (1, 'human', '[diff 코멘트] index.html: 문구를 fixed로 바꿔줘')`,
    ).run();
    const deps: LoopDeps = {
      sdk: makeFakeSdk(),
      repoRoot,
      workRoot,
      expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
      executeGit: (argv: string[]) => {
        execFileSync(argv[0], argv.slice(1), { stdio: 'pipe', env: GIT_ENV });
      },
      gitOutput: (argv: string[]) =>
        execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8', env: GIT_ENV }),
    };
    await runLoop(db, deps);
    assert.equal(getGoal(db, 1)?.status, 'ready_to_merge');
    const fix = db
      .prepare(`SELECT key, status, contract FROM tasks WHERE goal_id = 1 AND kind = 'fix'`)
      .get() as { key: string; status: string; contract: string } | undefined;
    assert.equal(fix?.key, 'FIXO1');
    assert.equal(fix?.status, 'done');
    assert.match(fix?.contract ?? '', /index\.html: 문구를 fixed로 바꿔줘/);
    const requests = db
      .prepare(`SELECT status, COUNT(*) AS c FROM human_requests WHERE goal_id = 1 AND kind = 'merge_ready' GROUP BY status`)
      .all() as Array<{ status: string; c: number }>;
    assert.deepEqual(
      Object.fromEntries(requests.map((row) => [row.status, row.c])),
      { cancelled: 1, open: 1 },
    );
    const comments = db
      .prepare(`SELECT author, body, answered_at FROM goal_comments WHERE goal_id = 1 ORDER BY id`)
      .all() as Array<{ author: string; body: string; answered_at: string | null }>;
    assert.ok(comments[0]?.answered_at);
    assert.match(comments[1]?.body ?? '', /수정 작업 FIXO1를 만들었고/);
    const pushed = execFileSync('git', ['-C', origin, 'show', 'factory/f1/g1-goal:index.html']).toString();
    assert.match(pushed, /fixed/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
