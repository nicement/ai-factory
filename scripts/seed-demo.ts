import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, resolveDbPath } from '../app/daemon/main.ts';
import { setOperatorToken } from '../app/web/auth.ts';

const PLAN_BODY = {
  summary: 'README에 한 줄을 추가한다',
  decisions: [
    { topic: 'readme_line', choice: '마지막 줄에 한 줄 추가', rationale: '범위를 한 줄로 한정한다' },
  ],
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

function seed(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    const existing = db.prepare(`SELECT COUNT(*) AS n FROM goals`).get() as { n: number };
    if (existing.n > 0) {
      console.log('demo data already present, nothing seeded');
      return;
    }
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    const demoToken = randomBytes(16).toString('hex');
    setOperatorToken(db, 1, demoToken);
    db.prepare(
      `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name, subscription_type, limit_status, login_expires_at)
       VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org', 'pro', 'ok', datetime('now', '+30 days'))`,
    ).run();
    db.prepare(
      `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd, status) VALUES ('f1', 'factory 1', 1, 10, 'idle')`,
    ).run();
    db.prepare(
      `INSERT INTO factories (id, label, expected_account_id, daily_budget_usd, status) VALUES ('f2', 'factory 2', 1, 10, 'idle')`,
    ).run();
    db.prepare(
      `INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'practice/repo', 'main', 'f1')`,
    ).run();
    db.prepare(
      `INSERT INTO rules (id, scope, topic_pattern, answer, created_by) VALUES (1, 'global', 'new_dependency', '새 의존성 금지', 1)`,
    ).run();
    const goals: Array<[string, string, string]> = [
      ['README 한 줄 수정', 'README.md 마지막 줄에 한 줄을 추가한다', 'plan_review'],
      ['사용량 화면 다듬기', '사용량 화면의 표를 읽기 쉽게 정리한다', 'queued'],
      ['인박스 묶음 처리', '인박스 항목을 묶어서 처리한다', 'running'],
      ['칸반 열 정리', '칸반 열을 줄여 한 화면에 들어오게 한다', 'reviewing'],
      ['대시보드 다크 모드', '운영체제 다크 모드를 따른다', 'ready_to_merge'],
      ['운영 화면 정리', '운영 화면의 바이트 표기를 사람이 읽기 쉽게 바꾼다', 'done'],
      ['로그인 만료 경고', '로그인 만료가 가까우면 경고한다', 'waiting_human'],
    ];
    for (const [title, body, status] of goals) {
      db.prepare(
        `INSERT INTO goals (factory_id, repo_id, title, body, created_by, status)
         VALUES ('f1', 1, ?, ?, 1, ?)`,
      ).run(title, body, status);
    }
    const runRow = db
      .prepare(
        `INSERT INTO runs (goal_id, role, factory_id, claude_account_id, trigger, account_verified, cost_usd, cost_source, input_tokens, output_tokens, ended_at)
         VALUES (1, 'planner', 'f1', 1, 'start', 1, 1.25, 'delta', 1200, 800, datetime('now', '-1 hour'))`,
      )
      .run();
    const runId = Number(runRow.lastInsertRowid);
    db.prepare(
      `INSERT INTO run_messages (run_id, seq, type, subtype, tool_name, bytes_raw, redactions, preview, body)
       VALUES (?, 1, 'assistant', NULL, NULL, 0, 0, '계획을 작성했습니다', '{"text": "계획을 작성했습니다. README.md 마지막 줄에 한 줄을 추가합니다."}')`,
    ).run(runId);
    db.prepare(
      `INSERT INTO run_messages (run_id, seq, type, subtype, tool_name, bytes_raw, redactions, preview, body)
       VALUES (?, 2, 'tool_result', NULL, 'Read', 0, 0, 'README.md', '{"text": "README.md를 읽었습니다. 첫 문단은 한 줄 요약입니다."}')`,
    ).run(runId);
    const planRow = db
      .prepare(
        `INSERT INTO plans (goal_id, version, summary, body, run_id, status)
         VALUES (1, 1, ?, ?, ?, 'proposed')`,
      )
      .run(PLAN_BODY.summary, JSON.stringify(PLAN_BODY), runId);
    const planId = Number(planRow.lastInsertRowid);
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt, plan_id, created_run_id)
       VALUES (1, 'plan_approval', ?, ?, ?)`,
    ).run(PLAN_BODY.summary, planId, runId);
    db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (3, 'question', '새 의존성을 추가해도 되나요?')`,
    ).run();
    const runningPlanId = Number(
      db
        .prepare(
          `INSERT INTO plans (goal_id, version, summary, body, run_id, status)
           VALUES (3, 1, '인박스 항목을 묶어서 처리한다', ?, ?, 'approved')`,
        )
        .run(JSON.stringify(PLAN_BODY), runId).lastInsertRowid,
    );
    const taskRow = db
      .prepare(
        `INSERT INTO tasks (goal_id, plan_id, key, kind, title, status, contract) VALUES (3, ?, 'inbox-batch', 'implement', '인박스 묶음 처리', 'blocked', ?)`,
      )
      .run(runningPlanId, JSON.stringify(PLAN_BODY.tasks[0]?.contract ?? {}));
    const taskId = Number(taskRow.lastInsertRowid);
    db.prepare(
      `INSERT INTO blocks (task_id, goal_id, topic, detail, run_id) VALUES (?, 3, 'dependency', '새 의존성이 필요합니다', ?)`,
    ).run(taskId, runId);
    db.prepare(
      `INSERT INTO knowledge (scope, title, body, status, proposed_by, source_goal_id) VALUES ('global', 'README 한 줄은 마지막 줄에 추가한다', 'README 변경은 마지막 줄에 한 줄만 추가한다', 'proposed', 1, 1)`,
    ).run();
    console.log(`demo data seeded into ${dbPath}`);
    console.log(`demo operator login: owner / ${demoToken}`);
  } finally {
    db.close();
  }
}

const argPath = process.argv[2];
const dbPath = argPath ? path.resolve(argPath) : resolveDbPath({});
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
seed(dbPath);
