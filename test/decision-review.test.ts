import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { runGoalStep } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { answerDecisionLookup } from '../app/daemon/questions.ts';
import type { QueryRequest } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

function setup(): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-decision-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'o@e', 'Org');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main'), (2, 'practice/other', 'main');
    INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES
      (1, 1, 't', 'b', 1, 'reviewing', 'f1'), (2, 1, 't2', 'b', 1, 'done', 'f1'), (3, 2, 't3', 'b', 1, 'done', 'f1');
    INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'));
    INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved');
    INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status) VALUES (1, 1, 'A', 'implement', 't', '{"verify_cmd":"npm test"}', '[]', 'done');
    INSERT INTO decisions (id, goal_id, topic, choice, rationale, source, status) VALUES
      (10, 1, '날짜 형식', 'ISO', NULL, 'assumption', 'active'),
      (11, 1, '정렬', '최신순', '기존 화면과 같음', 'assumption', 'active'),
      (12, 1, '색상', '파랑', NULL, 'plan', 'active'),
      (13, 2, '시간대', '서울', NULL, 'human', 'active'),
      (14, 3, '비밀 주제', '다른 레포', NULL, 'human', 'active');`);
  return { db, dir };
}

function makeDeps(dir: string, review: unknown, requests: QueryRequest[]): LoopDeps {
  return {
    sdk: {
      query(request) {
        requests.push(request);
        return {
          accountInfo: async () => ({ email: 'o@e', organization: 'Org' }),
          async *[Symbol.asyncIterator]() {
            yield { type: 'tool_use', tool_name: 'submit_review', input: review };
            yield { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'r' };
          },
        };
      },
    },
    repoRoot: dir,
    workRoot: dir,
    expectedAccount: { email: 'o@e', orgName: 'Org', claudeAccountId: 1 },
    executeGit: () => {},
  };
}

test('리뷰: 가정을 번호와 함께 보여주고, 거절하면 통과라도 수정으로 돌린다', async () => {
  const { db, dir } = setup();
  try {
    const requests: QueryRequest[] = [];
    const review = {
      verdict: 'pass',
      findings: [],
      assumptions: [
        { decision_id: 10, verdict: 'rejected', reason: '화면은 한국식 날짜를 쓴다' },
        { decision_id: 11, verdict: 'accepted' },
        { decision_id: 12, verdict: 'rejected', reason: '가정이 아니다' },
      ],
    };
    const result = await runGoalStep(db, makeDeps(dir, review, requests), 1);
    assert.equal(result.status, 'fixing');
    const prompt = requests[0]?.prompt ?? '';
    assert.match(prompt, /decision_id 10: 날짜 형식: ISO/);
    assert.doesNotMatch(prompt, /decision_id 12/);
    const rows = db.prepare(`SELECT id, status, review_note FROM decisions WHERE goal_id = 1 ORDER BY id`).all() as Array<{
      id: number;
      status: string;
      review_note: string | null;
    }>;
    assert.deepEqual(rows.map((row) => row.status), ['rejected', 'active', 'active']);
    const fixes = db.prepare(`SELECT contract FROM tasks WHERE kind = 'fix'`).all() as Array<{ contract: string }>;
    assert.equal(fixes.length, 1);
    assert.match(fixes[0]?.contract ?? '', /날짜 형식 = ISO. 거절 이유: 화면은 한국식 날짜를 쓴다/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('리뷰: 가정을 모두 받아들이면 그대로 통과한다', async () => {
  const { db, dir } = setup();
  try {
    const review = { verdict: 'pass', assumptions: [{ decision_id: 10, verdict: 'accepted' }] };
    const result = await runGoalStep(db, makeDeps(dir, review, []), 1);
    assert.equal(result.status, 'ready_to_merge');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('결정 조회: 규칙과 같은 레포의 결정을 돌려주고 다른 레포는 숨긴다', async () => {
  const { db, dir } = setup();
  try {
    db.prepare(`INSERT INTO rules (topic_pattern, answer, scope, enabled, created_by) VALUES ('배포*', '하지 않는다', 'global', 1, 1)`).run();
    const all = answerDecisionLookup(db, 1);
    assert.match(all, /\[owner rule\] 배포\*: 하지 않는다/);
    assert.match(all, /\[this goal, assumption\] 정렬: 최신순 \(기존 화면과 같음\)/);
    assert.match(all, /\[goal 2, human\] 시간대: 서울/);
    assert.doesNotMatch(all, /다른 레포/);
    assert.match(answerDecisionLookup(db, 1, '시간'), /^- \[goal 2, human\] 시간대: 서울$/);
    assert.match(answerDecisionLookup(db, 1, '배포 시점'), /하지 않는다/);
    assert.match(answerDecisionLookup(db, 1, '없는 주제'), /Recorded topics: .*정렬/);
    const requests: QueryRequest[] = [];
    await runGoalStep(db, makeDeps(dir, { verdict: 'pass' }, requests), 1);
    assert.match(requests[0]?.lookupDecisions?.('색상') ?? '', /파랑/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
