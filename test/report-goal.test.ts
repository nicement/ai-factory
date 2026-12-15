import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { runLoop, getGoal } from '../app/daemon/main.ts';
import {
  goalRequiresReportDeliverable,
  validatePlanSubmission,
} from '../app/daemon/tools.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'factory-test',
  GIT_AUTHOR_EMAIL: 'factory@test',
  GIT_COMMITTER_NAME: 'factory-test',
  GIT_COMMITTER_EMAIL: 'factory@test',
};

const PLAN_DRAFT = {
  deliverable: 'report',
  summary: '보안 개선점을 파악해 보고서로 정리한다. 코드는 고치지 않는다.',
  decisions: [],
  tasks: [
    {
      key: 'audit',
      kind: 'implement',
      title: '보안 감사 보고서 작성',
      depends_on: [],
      contract: {
        spec: 'docs/security/README.md에 보안 개선점을 정리한다',
        acceptance: '보고서 파일이 있고 심각도가 적혀 있다',
        scope_in: ['docs/security/README.md'],
        scope_out: ['코드 변경'],
        owned_paths: ['docs/security/README.md'],
        defaults: ['코드는 고치지 않는다'],
        verify_cmd: 'grep -q "심각도" docs/security/README.md',
        topics: ['security'],
      },
    },
  ],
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
      if (request.prompt.startsWith('Plan goal')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-plan' },
          { type: 'tool_use', tool_name: 'submit_plan', input: PLAN_DRAFT },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-plan' },
        ]);
      }
      if (request.prompt.startsWith('implement task')) {
        const cwd = request.cwd ?? '';
        fs.mkdirSync(path.join(cwd, 'docs/security'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'docs/security/README.md'), '# 보안 보고서\n\n심각도 높음: 예시\n');
        execFileSync('git', ['-C', cwd, 'add', 'docs/security/README.md']);
        execFileSync('git', ['-C', cwd, 'commit', '-q', '-m', '보안 보고서'], { env: GIT_ENV });
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-impl' },
          { type: 'assistant', text: 'done' },
          { type: 'result', subtype: 'success', total_cost_usd: 0.02, session_id: 'fake-impl' },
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

test('보고서 목표는 push와 PR 없이 대시보드 보고서로 완료된다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-report-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, 8);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    db.prepare(
      `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
       VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
    ).run();
    db.prepare(
      `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'factory 1', 1, 10)`,
    ).run();
    db.prepare(
      `INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'practice/repo', 'main', 'f1')`,
    ).run();
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by, status)
       VALUES (1, 1, '보안 개선점 파악하기', '취약점 및 개선점을 파악한다', 1, 'queued')`,
    ).run();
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
    const ghCalls: string[][] = [];
    const deps: LoopDeps = {
      sdk: makeFakeSdk(),
      repoRoot,
      workRoot,
      expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
      approvePlan: () => true,
      executeGit: (argv: string[]) => {
        if (argv[0] === 'gh') {
          ghCalls.push(argv);
          return;
        }
        execFileSync(argv[0], argv.slice(1), { stdio: 'pipe', env: GIT_ENV });
      },
      gitOutput: (argv: string[]) => {
        if (argv[0] === 'gh') {
          ghCalls.push(argv);
          return 'https://github.com/practice/repo/pull/1\n';
        }
        return execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8', env: GIT_ENV });
      },
    };
    const summary = await runLoop(db, deps);
    assert.equal(summary.readyToMerge, 0);
    assert.equal(getGoal(db, 1)?.status, 'done');
    assert.deepEqual(ghCalls, []);
    const prCount = db
      .prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE goal_id = 1 AND kind = 'pr'`)
      .get() as { c: number };
    assert.equal(prCount.c, 0);
    const mergeRequests = db
      .prepare(`SELECT COUNT(*) AS c FROM human_requests WHERE goal_id = 1 AND kind = 'merge_ready'`)
      .get() as { c: number };
    assert.equal(mergeRequests.c, 0);
    const report = db
      .prepare(`SELECT body FROM goal_messages WHERE goal_id = 1 AND kind = 'report'`)
      .get() as { body: string } | undefined;
    assert.match(report?.body ?? '', /보안 보고서/);
    assert.match(report?.body ?? '', /docs\/security\/README\.md/);
    const originBranches = execFileSync('git', ['-C', origin, 'branch', '--format=%(refname:short)'])
      .toString()
      .trim();
    assert.equal(originBranches, 'main');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 만들지 말라는 목표는 코드 수정 계획으로 제출할 수 없다', () => {
  const goalText = '보안 개선점 파악하기\n보안 취약점을 개선하기 위한 계획을 만들자. pr만들지 마.';
  assert.equal(goalRequiresReportDeliverable(goalText), true);
  const codePlan = {
    ...PLAN_DRAFT,
    deliverable: 'code',
    tasks: [
      {
        ...PLAN_DRAFT.tasks[0],
        contract: {
          ...PLAN_DRAFT.tasks[0].contract,
          owned_paths: ['src/auth.ts'],
          scope_in: ['src/auth.ts'],
        },
      },
    ],
  };
  assert.match(validatePlanSubmission(codePlan, goalText).join('\n'), /deliverable must be "report"/);
  assert.deepEqual(validatePlanSubmission(PLAN_DRAFT, goalText), []);
});

test('보고서 계획은 코드 파일을 소유할 수 없고 일반 구현 목표는 강제되지 않는다', () => {
  const disguisedCodePlan = {
    ...PLAN_DRAFT,
    tasks: [
      {
        ...PLAN_DRAFT.tasks[0],
        contract: {
          ...PLAN_DRAFT.tasks[0].contract,
          owned_paths: ['src/auth.ts'],
        },
      },
    ],
  };
  assert.match(
    validatePlanSubmission(disguisedCodePlan).join('\n'),
    /markdown report files only/,
  );
  assert.equal(
    goalRequiresReportDeliverable('로그인 버그 수정\n계획대로 구현하고 PR을 만들어줘.'),
    false,
  );
});
