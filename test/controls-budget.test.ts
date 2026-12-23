import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import {
  applyPendingControls,
  buildSessionPrompt,
  getGoal,
  runGoalStep,
  runLoop,
  runSession,
} from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { setGoalStatus } from '../app/daemon/core.ts';
import { estimateProviderCost } from '../app/daemon/runsession.ts';
import type { QueryRequest, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const CONTRACT = {
  spec: 's', acceptance: 'a', scope_in: ['src'], scope_out: ['x'], owned_paths: ['src/a.ts', 'src/b.ts'],
  defaults: ['d'], verify_cmd: 'npm test', topics: ['t'],
};

function setup(status: string, budget: number | null = null): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-controls-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'o@e', 'Org')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main')`).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id, budget_usd) VALUES (1, 1, 't', 'b', 1, ?, 'f1', ?)`,
  ).run(status, budget);
  db.prepare(
    `INSERT INTO runs (id, goal_id, role, factory_id, trigger, cost_usd, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', 2, datetime('now'))`,
  ).run();
  return { db, dir };
}

function setSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run(key, value);
}

function addPlan(db: DatabaseSync, deliverable = 'code'): void {
  db.prepare(
    `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', ?, 1, 'proposed')`,
  ).run(JSON.stringify({ deliverable, summary: 's', tasks: [{ key: 'A', kind: 'implement', title: 't', depends_on: [], contract: CONTRACT }] }));
}

function makeDeps(dir: string, messages: unknown[], requests: QueryRequest[] = [], hang = false): LoopDeps {
  const sdk: SdkQueryFactory = {
    query(request) {
      requests.push(request);
      return {
        accountInfo: async () => ({ email: 'o@e', organization: 'Org' }),
        async *[Symbol.asyncIterator]() {
          for (const message of messages) yield message;
          if (hang) await new Promise(() => {});
        },
      };
    },
  };
  return {
    sdk,
    repoRoot: dir,
    workRoot: dir,
    expectedAccount: { email: 'o@e', orgName: 'Org', claudeAccountId: 1 },
    executeGit: () => {},
    gitOutput: () => 'https://github.com/practice/repo/pull/1',
    verify: () => true,
  };
}

const SESSION = { goalId: 1, taskId: null, role: 'planner', factoryId: 'f1', trigger: 'start', prompt: 'x' } as const;
const DONE = { type: 'result', subtype: 'success', total_cost_usd: 0.1, session_id: 's1' };

function close(t: { db: DatabaseSync; dir: string }): void {
  t.db.close();
  fs.rmSync(t.dir, { recursive: true, force: true });
}

test('목표 예산: 다 쓰면 세션을 시작하지 않고 카드로 알린다', async () => {
  const t = setup('planning', 2);
  try {
    const requests: QueryRequest[] = [];
    await runLoop(t.db, makeDeps(t.dir, [DONE], requests));
    await runLoop(t.db, makeDeps(t.dir, [DONE], requests));
    assert.equal(requests.length, 0);
    assert.equal(getGoal(t.db, 1)?.status, 'waiting_human');
    const cards = t.db.prepare(`SELECT prompt FROM human_requests WHERE status = 'open'`).all() as Array<{ prompt: string }>;
    assert.equal(cards.length, 1);
    assert.match(cards[0]?.prompt ?? '', /목표 예산에 닿았습니다 \(사용 \$2\.00 \/ 예산 \$2\.00\)/);
  } finally {
    close(t);
  }
});

test('목표 예산: 남은 금액을 세션 상한으로 넘기고 세션 안에서 닿으면 멈춘다', async () => {
  const t = setup('planning', 5);
  try {
    const requests: QueryRequest[] = [];
    const stopped = { type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 3, session_id: 's1' };
    const outcome = await runSession(t.db, makeDeps(t.dir, [stopped], requests), SESSION);
    assert.equal(requests[0]?.maxBudgetUsd, 3);
    assert.equal(outcome.blockedUnit, 'goal_budget');
    assert.equal(outcome.error, undefined);
    assert.equal(getGoal(t.db, 1)?.status, 'waiting_human');
  } finally {
    close(t);
  }
});

test('다른 제공자 비용은 토큰으로 추정한다', () => {
  assert.equal(estimateProviderCost({ inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 500_000 }, 2, 10), 2.1);
  assert.equal(estimateProviderCost(undefined, 2, 10), null);
});

for (const action of ['cancel', 'pause'] as const) {
  test(`실행 중 ${action}: 세션을 끊고 바로 적용한다`, async () => {
    const t = setup('planning');
    try {
      const requests: QueryRequest[] = [];
      const running = runLoop(t.db, makeDeps(t.dir, [], requests, true));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(requests.length, 1);
      t.db.prepare(`INSERT INTO controls (goal_id, action, requested_by) VALUES (1, ?, 1)`).run(action);
      await running;
      assert.equal(requests[0]?.signal?.aborted, true);
      assert.equal(getGoal(t.db, 1)?.status, action === 'cancel' ? 'cancelled' : 'paused');
      const run = t.db.prepare(`SELECT result_subtype, ended_at FROM runs ORDER BY id DESC LIMIT 1`).get() as {
        result_subtype: string;
        ended_at: string | null;
      };
      assert.equal(run.result_subtype, 'interrupted');
      assert.ok(run.ended_at);
    } finally {
      close(t);
    }
  });
}

test('공장 정지도 실행 중인 세션을 끊는다', async () => {
  const t = setup('planning');
  try {
    const running = runLoop(t.db, makeDeps(t.dir, [], [], true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    t.db.prepare(`INSERT INTO controls (factory_id, action, requested_by) VALUES ('f1', 'stop', 1)`).run();
    await running;
    assert.equal(getGoal(t.db, 1)?.status, 'cancelled');
  } finally {
    close(t);
  }
});

test('재개 auto: 멈추기 전 단계로 돌아간다', () => {
  const t = setup('reviewing');
  try {
    const goal = getGoal(t.db, 1);
    assert.ok(goal);
    setGoalStatus(t.db, goal, 'pause');
    t.db
      .prepare(`INSERT INTO controls (goal_id, action, payload, requested_by) VALUES (1, 'resume', '{"resume_to":"auto"}', 1)`)
      .run();
    applyPendingControls(t.db, 1);
    assert.equal(getGoal(t.db, 1)?.status, 'reviewing');
  } finally {
    close(t);
  }
});

test('게이트 모드: 강제는 승인을 기다리고 관찰은 기록하고 통과한다', async () => {
  for (const mode of ['enforce', 'observe', 'off']) {
    const t = setup('plan_review');
    try {
      setSetting(t.db, 'rule_gate_mode', mode);
      addPlan(t.db);
      t.db.prepare(`INSERT INTO human_requests (goal_id, kind, prompt, plan_id) VALUES (1, 'plan_approval', 'p', 1)`).run();
      const deps = makeDeps(t.dir, [{ ...DONE, is_error: true }]);
      await runGoalStep(t.db, deps, 1);
      const plan = t.db.prepare(`SELECT status FROM plans WHERE id = 1`).get() as { status: string };
      const gates = t.db.prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'gate'`).get() as { c: number };
      assert.equal(plan.status, mode === 'enforce' ? 'proposed' : 'approved', mode);
      assert.equal(gates.c, mode === 'observe' ? 1 : 0, mode);
    } finally {
      close(t);
    }
  }
});

test('리뷰 수정 상한: 설정한 횟수만큼 자동으로 고친다', async () => {
  for (const [max, used, expected] of [[0, 0, 'waiting_human'], [2, 1, 'fixing'], [2, 2, 'waiting_human'], [3, 2, 'fixing']] as const) {
    const t = setup('reviewing');
    try {
      setSetting(t.db, 'rule_max_fix_rounds', String(max));
      addPlan(t.db);
      t.db.prepare(`UPDATE plans SET status = 'approved'`).run();
      t.db.prepare(`UPDATE goals SET fix_rounds = ?`).run(used);
      t.db
        .prepare(
          `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status) VALUES (1, 1, 'A', 'implement', 't', ?, '[]', 'done')`,
        )
        .run(JSON.stringify(CONTRACT));
      const review = { type: 'tool_use', tool_name: 'submit_review', input: { verdict: 'changes', findings: [{ summary: 'f' }] } };
      const result = await runGoalStep(t.db, makeDeps(t.dir, [review, DONE]), 1);
      assert.equal(result.status, expected, `${max}/${used}`);
    } finally {
      close(t);
    }
  }
});

test('마스터 통합 확인의 수정 지시는 PR 전에 실제로 실행된다', async () => {
  const t = setup('running');
  try {
    addPlan(t.db);
    t.db.prepare(`UPDATE plans SET status = 'approved'`).run();
    t.db
      .prepare(
        `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status, branch, worktree_path)
         VALUES (1, 1, 'A', 'implement', 't', ?, '[]', 'done', 'factory/f1/g1-a', 'w')`,
      )
      .run(JSON.stringify(CONTRACT));
    const prompts: string[] = [];
    const deps = makeDeps(t.dir, []);
    deps.sdk = {
      query(request) {
        prompts.push(request.prompt.split('\n')[0] ?? '');
        const call = request.prompt.startsWith('You are the master')
          ? { type: 'tool_use', tool_name: 'master_decision', input: { action: 'retry', instruction: '빠진 부분을 채운다' } }
          : { type: 'tool_use', tool_name: 'submit_review', input: { verdict: 'pass' } };
        return {
          accountInfo: async () => ({ email: 'o@e', organization: 'Org' }),
          async *[Symbol.asyncIterator]() {
            yield call;
            yield DONE;
          },
        };
      },
    };
    const calls: string[] = [];
    deps.gitOutput = (argv) => {
      calls.push(argv.join(' '));
      if (argv.includes('status')) return '';
      if (argv.includes('rev-list')) return '1';
      return 'https://github.com/practice/repo/pull/1';
    };
    const result = await runGoalStep(t.db, deps, 1);
    assert.equal(result.status, 'ready_to_merge');
    assert.ok(prompts.some((prompt) => prompt.startsWith('fix task FIXM1')));
    const fix = t.db.prepare(`SELECT status FROM tasks WHERE key = 'FIXM1'`).get() as { status: string };
    assert.equal(fix.status, 'done');
    assert.equal(calls.filter((call) => call.startsWith('gh pr create')).length, 1);
  } finally {
    close(t);
  }
});

test('에이전트 단계 추가를 끄면 계획 프롬프트가 요청한 단계만 허용한다', () => {
  const t = setup('planning');
  try {
    const goal = getGoal(t.db, 1);
    assert.ok(goal);
    assert.match(buildSessionPrompt('Plan', goal, ''), /Stages are not fixed/);
    assert.match(buildSessionPrompt('Plan', goal, '', '', '', '', '', false), /Do not add extra verification/);
  } finally {
    close(t);
  }
});
