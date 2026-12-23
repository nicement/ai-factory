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
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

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

function makeFakeSdk(plan: unknown = PLAN_DRAFT, observed: { synthesisFindings?: string } = {}): SdkQueryFactory {
  return {
    query(request) {
      if (request.prompt.startsWith('Plan goal')) {
        return fakeHandle([
          { type: 'system', subtype: 'init', session_id: 'fake-plan' },
          { type: 'tool_use', tool_name: 'submit_plan', input: plan },
          { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-plan' },
        ]);
      }
      if (request.prompt.startsWith('implement task')) {
        const cwd = request.cwd ?? '';
        const key = request.prompt.match(/^implement task ([^:]+):/)?.[1] ?? 'task';
        const contractText = request.prompt.split('Task contract:\n')[1]?.split('\nWork only')[0] ?? '{}';
        const contract = JSON.parse(contractText) as { owned_paths: string[] };
        let extra = '';
        if (key === 'S8') {
          const findings = ['docs/security/findings/a1.md', 'docs/security/findings/a2.md']
            .map((file) => fs.existsSync(path.join(cwd, file)) ? fs.readFileSync(path.join(cwd, file), 'utf-8') : '')
            .join('\n');
          observed.synthesisFindings = findings;
          extra = `\n통합 근거:\n${findings}\n`;
        }
        for (const owned of contract.owned_paths) {
          fs.mkdirSync(path.dirname(path.join(cwd, owned)), { recursive: true });
          fs.writeFileSync(path.join(cwd, owned), `# 보안 보고서 ${key}\n\n심각도 높음: ${key} 결과\n${extra}`);
        }
        execFileSync('git', ['-C', cwd, 'add', ...contract.owned_paths]);
        execFileSync('git', ['-C', cwd, 'commit', '-q', '-m', `보안 보고서 ${key}`], { env: GIT_ENV });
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

async function runReportGoal(plan: unknown, observed: { synthesisFindings?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-report-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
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
      sdk: makeFakeSdk(plan, observed),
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
    const prCount = db
      .prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE goal_id = 1 AND kind = 'pr'`)
      .get() as { c: number };
    const mergeRequests = db
      .prepare(`SELECT COUNT(*) AS c FROM human_requests WHERE goal_id = 1 AND kind = 'merge_ready'`)
      .get() as { c: number };
    const report = db
      .prepare(`SELECT body FROM goal_messages WHERE goal_id = 1 AND kind = 'report'`)
      .get() as { body: string } | undefined;
    const originBranches = execFileSync('git', ['-C', origin, 'branch', '--format=%(refname:short)'])
      .toString()
      .trim();
    return {
      summary,
      status: getGoal(db, 1)?.status,
      ghCalls,
      prCount: prCount.c,
      mergeRequests: mergeRequests.c,
      report: report?.body ?? '',
      originBranches,
    };
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('보고서 목표는 push와 PR 없이 대시보드 보고서로 완료된다', async () => {
  const result = await runReportGoal(PLAN_DRAFT);
  assert.equal(result.summary.readyToMerge, 0);
  assert.equal(result.status, 'done');
  assert.deepEqual(result.ghCalls, []);
  assert.equal(result.prCount, 0);
  assert.equal(result.mergeRequests, 0);
  assert.match(result.report, /보안 보고서/);
  assert.match(result.report, /docs\/security\/README\.md/);
  assert.equal(result.originBranches, 'main');
});

test('통합 보고서 작업은 선행 보고서 파일을 실제로 읽고 완료된다', async () => {
  const task = (key: string, owned: string, dependsOn: string[]) => ({
    key,
    kind: 'implement',
    title: `${key} 보고서`,
    depends_on: dependsOn,
    contract: {
      spec: `${owned}에 결과를 정리한다`,
      acceptance: '보고서 파일이 있고 심각도가 적혀 있다',
      scope_in: [owned],
      scope_out: ['코드 변경'],
      owned_paths: [owned],
      defaults: ['코드는 고치지 않는다'],
      verify_cmd: `grep -q "심각도" ${owned}`,
      topics: ['security'],
    },
  });
  const plan = {
    deliverable: 'report',
    summary: '영역별 보고서를 병렬로 쓰고 통합한다. 코드는 고치지 않는다.',
    decisions: [],
    tasks: [
      task('A1', 'docs/security/findings/a1.md', []),
      task('A2', 'docs/security/findings/a2.md', []),
      task('S8', 'docs/security/remediation-plan.md', ['A1', 'A2']),
    ],
  };
  const observed: { synthesisFindings?: string } = {};
  const result = await runReportGoal(plan, observed);
  assert.equal(result.status, 'done');
  assert.match(observed.synthesisFindings ?? '', /A1 결과/);
  assert.match(observed.synthesisFindings ?? '', /A2 결과/);
  assert.match(result.report, /findings\/a1\.md/);
  assert.match(result.report, /findings\/a2\.md/);
  assert.match(result.report, /remediation-plan\.md/);
  assert.equal(result.report.match(/## docs\/security\/findings\/a1\.md/g)?.length, 1);
  assert.deepEqual(result.ghCalls, []);
  assert.equal(result.prCount, 0);
  assert.equal(result.originBranches, 'main');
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

test('보고서라는 말이 들어간 개발 목표는 보고서 목표로 강제하지 않는다', () => {
  const development = [
    '월간 보고서 작성 기능 추가',
    '보고서 만들기 버튼 버그 수정',
    '보고서 작성 화면이 느리다. 속도를 개선한다.',
    '분석만 하면 멈추는 오류 수정',
    '사용자가 보고서를 작성하는 페이지 구현',
    'Fix the report only view',
    '보고서를 작성해 주는 API를 추가한다.',
  ];
  for (const text of development) assert.equal(goalRequiresReportDeliverable(text), false, text);
});

test('조사와 보고서만 요청한 목표는 보고서 목표다', () => {
  const reports = [
    '보안 개선점을 조사해 보고서를 작성해줘',
    '보안 점검\n개선점을 찾아 보고서로 정리한다.',
    '성능 보강계획서 작성',
    '현재 구조 분석만 해줘.',
    '구조 파악만',
    '보고서만 작성해 주세요',
    '느린 화면 개선 방안을 조사해줘. 코드는 수정하지 마.',
    '버튼 기능 추가 계획을 세워줘. PR 만들지 마.',
    'Security audit only.',
  ];
  for (const text of reports) assert.equal(goalRequiresReportDeliverable(text), true, text);
});
