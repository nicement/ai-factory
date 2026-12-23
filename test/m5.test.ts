import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyMigration, applyPendingMigrations, getSchemaVersion } from '../app/shared/db.ts';
import { createWebServer } from '../app/web/server.ts';
import { setOperatorToken } from '../app/web/auth.ts';
import { storeRunMessage } from '../app/daemon/run_messages.ts';
import { getGoal, setGoalStatus } from '../app/daemon/main.ts';
import { archiveRun } from '../app/daemon/archive.ts';
import type { Server } from 'node:http';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION1 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION2 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/002_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION3 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/003_init.sql', import.meta.url),
  'utf-8',
);

const PLAN_DRAFT = {
  summary: 'README에 한 줄을 추가한다',
  decisions: [{ topic: 'readme_line', choice: '마지막 줄에 한 줄 추가', rationale: '범위를 한 줄로 한정한다' }],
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

interface TestServer {
  db: DatabaseSync;
  server: Server;
  base: string;
  cookies: string;
  csrf: string;
  dir: string;
  transcriptsDir: string;
  close: () => Promise<void>;
}

function seedBase(db: DatabaseSync): void {
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  setOperatorToken(db, 1, 'test-token');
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
  db.prepare(`INSERT INTO rules (id, scope, topic_pattern, answer, created_by) VALUES (1, 'global', 'new_dependency', '새 의존성 금지', 1)`).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, status, created_by) VALUES (1, 1, 'README 한 줄', '본문', 'plan_review', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, status, created_by) VALUES (2, 1, '두 번째 목표', '본문', 'queued', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, status, created_by) VALUES (3, 1, '끝난 목표', '본문', 'done', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO runs (id, goal_id, role, factory_id, claude_account_id, trigger, cost_usd, cost_source, started_at, ended_at, transcript_state)
     VALUES (1, 1, 'planner', 'f1', 1, 'start', 0.5, 'first', datetime('now'), datetime('now'), 'hot')`,
  ).run();
  db.prepare(
    `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 'README에 한 줄을 추가한다', ?, 1, 'proposed')`,
  ).run(JSON.stringify(PLAN_DRAFT));
  db.prepare(
    `INSERT INTO human_requests (id, goal_id, kind, prompt, plan_id, status) VALUES (1, 1, 'plan_approval', '계획을 승인해주세요', 1, 'open')`,
  ).run();
  db.prepare(
    `INSERT INTO human_requests (id, goal_id, kind, prompt, status) VALUES (2, 1, 'question', '이 줄을 넣을까요?', 'open')`,
  ).run();
  db.prepare(
    `INSERT INTO decisions (id, goal_id, topic, choice, source, status) VALUES (1, 1, 'line_text', '환영합니다', 'assumption', 'pending_review')`,
  ).run();
  db.prepare(
    `INSERT INTO artifacts (id, goal_id, kind, ref, note) VALUES (1, 1, 'pr', 'https://example.invalid/pr/1', 'PR 1')`,
  ).run();
  db.prepare(
    `INSERT INTO artifacts (id, goal_id, kind, ref, note) VALUES (2, 1, 'branch', 'factory/f1/g1-readme-line', '작업 브랜치')`,
  ).run();
  storeRunMessage(db, 1, 1, {
    type: 'assistant',
    toolName: 'Edit',
    body: {
      content: [
        {
          type: 'tool_use',
          name: 'Edit',
          input: { file_path: 'README.md', old_string: 'old line', new_string: 'new line' },
        },
      ],
    },
  });
}

async function makeServer(): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-m5-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = openDatabase(dbPath);
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  seedBase(db);
  const transcriptsDir = path.join(dir, 'transcripts');
  const attachmentsDir = path.join(dir, 'attachments');
  const backupsDir = path.join(dir, 'backups');
  const server = createWebServer(db, transcriptsDir, { dbPath, attachmentsDir, backupsDir });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('server did not listen');
  const base = `http://127.0.0.1:${address.port}`;
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: 'owner', token: 'test-token' }),
  });
  assert.equal(loginRes.status, 200);
  const pairs: string[] = [];
  let csrf = '';
  for (const cookie of loginRes.headers.getSetCookie()) {
    const pair = cookie.split(';')[0] as string;
    pairs.push(pair);
    if (pair.startsWith('factory_csrf=')) csrf = decodeURIComponent(pair.slice('factory_csrf='.length));
  }
  return {
    db,
    server,
    base,
    cookies: pairs.join('; '),
    csrf,
    dir,
    transcriptsDir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function authed(
  t: TestServer,
  reqPath: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${t.base}${reqPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: t.cookies, 'x-csrf-token': t.csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

test('002 마이그레이션: 템플릿·첨부 테이블과 purge_transcripts 제어가 생긴다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-m5-mig-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyMigration(db, 1, MIGRATION1);
    assert.equal(getSchemaVersion(db), 1);
    applyMigration(db, 2, MIGRATION2);
    assert.equal(getSchemaVersion(db), 2);
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('goal_templates', 'goal_attachments')`)
      .all();
    assert.equal(tables.length, 2);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    db.prepare(
      `INSERT INTO controls (action, payload, requested_by) VALUES ('purge_transcripts', '{}', 1)`,
    ).run();
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('칸반: 목표가 6개 열로 나뉜다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const res = await authed(s, '/api/kanban', 'GET');
  assert.equal(res.status, 200);
  const data = res.data as { columns: Array<{ key: string; label: string; goals: Array<{ id: number }> }> };
  assert.equal(data.columns.length, 6);
  assert.deepEqual(data.columns.map((c) => c.key), ['queued', 'planning', 'running', 'reviewing', 'approval', 'closed']);
  const byKey = new Map(data.columns.map((c) => [c.key, c.goals.map((g) => g.id)]));
  assert.deepEqual(byKey.get('planning'), [1]);
  assert.deepEqual(byKey.get('queued'), [2]);
  assert.deepEqual(byKey.get('closed'), [3]);
});

test('칸반: 보관된 목표는 archived 표시와 개수로 돌아와 복원할 수 있다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  s.db.prepare(`UPDATE goals SET archived = 1 WHERE id = 3`).run();
  const res = await authed(s, '/api/kanban', 'GET');
  assert.equal(res.status, 200);
  const data = res.data as {
    archived_count: number;
    columns: Array<{ key: string; goals: Array<{ id: number; archived: boolean }> }>;
  };
  assert.equal(data.archived_count, 1);
  const closed = data.columns.find((c) => c.key === 'closed');
  assert.deepEqual(closed?.goals.map((g) => [g.id, g.archived]), [[3, true]]);
});

test('PR 카드: PR 링크와 merge 준비 배지, CI는 추적하지 않는다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const res = await authed(s, '/api/goals/1/pr', 'GET');
  assert.equal(res.status, 200);
  const data = res.data as Record<string, unknown>;
  assert.equal((data['pr'] as Record<string, unknown>)['ref'], 'https://example.invalid/pr/1');
  assert.equal((data['branch'] as Record<string, unknown>)['ref'], 'factory/f1/g1-readme-line');
  assert.equal(data['merge_ready'], false);
  assert.equal(data['ci_status'], null);
  s.db.prepare(
    `INSERT INTO human_requests (goal_id, kind, prompt, status) VALUES (1, 'merge_ready', 'merge 준비', 'open')`,
  ).run();
  const res2 = await authed(s, '/api/goals/1/pr', 'GET');
  const data2 = res2.data as Record<string, unknown>;
  assert.equal(data2['merge_ready'], true);
});

test('diff 미리보기: Edit 도구 입력에서 파일별 변경을 뽑는다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const res = await authed(s, '/api/goals/1/diff', 'GET');
  assert.equal(res.status, 200);
  const data = res.data as {
    available: boolean;
    entries: Array<{ file: string; oldText: string; newText: string }>;
  };
  assert.equal(data.available, true);
  assert.equal(data.entries.length, 1);
  assert.equal(data.entries[0]?.file, 'README.md');
  assert.equal(data.entries[0]?.oldText, 'old line');
  assert.equal(data.entries[0]?.newText, 'new line');
  const res2 = await authed(s, '/api/goals/2/diff', 'GET');
  const data2 = res2.data as { available: boolean; entries: unknown[] };
  assert.equal(data2.available, false);
  assert.deepEqual(data2.entries, []);
});

test('부분 수정 후 승인: 작업 제목을 고치고 승인하면 고친 계획이 실행된다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const edited = await authed(s, '/api/plans/1', 'PATCH', {
    tasks: [{ key: 'readme-line', title: 'README 한 줄 추가 (수정됨)' }],
  });
  assert.equal(edited.status, 200);
  const bad = await authed(s, '/api/plans/1', 'PATCH', {
    tasks: [{ key: 'readme-line', contract: { verify_cmd: '' } }],
  });
  assert.equal(bad.status, 400);
  const approved = await authed(s, '/api/plans/1/approve', 'POST', {});
  assert.equal(approved.status, 200);
  const task = s.db
    .prepare(`SELECT title FROM tasks WHERE plan_id = 1`)
    .get() as { title: string };
  assert.equal(task.title, 'README 한 줄 추가 (수정됨)');
});

test('가정 판정 덮어쓰기: pending_review 가정을 받아들이거나 거부한다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const accepted = await authed(s, '/api/decisions/1/override', 'POST', {
    verdict: 'accepted',
    note: '괜찮다',
  });
  assert.equal(accepted.status, 200);
  const row = s.db.prepare(`SELECT status FROM decisions WHERE id = 1`).get() as { status: string };
  assert.equal(row.status, 'active');
  const again = await authed(s, '/api/decisions/1/override', 'POST', { verdict: 'rejected' });
  assert.equal(again.status, 400);
  s.db.prepare(
    `INSERT INTO decisions (id, goal_id, topic, choice, source, status) VALUES (2, 1, 'other', 'x', 'assumption', 'pending_review')`,
  ).run();
  const rejected = await authed(s, '/api/decisions/2/override', 'POST', { verdict: 'rejected' });
  assert.equal(rejected.status, 200);
  const fix = s.db
    .prepare(`SELECT key, kind FROM tasks WHERE goal_id = 1 AND kind = 'fix'`)
    .get() as { key: string; kind: string } | undefined;
  assert.equal(fix?.key, 'fix-2');
});

test('묶음 처리: 질문 두 개를 한 번에 답한다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const res = await authed(s, '/api/inbox/batch', 'POST', {
    items: [
      { source: 'request', id: 2, action: 'answer', answer: '네, 넣으세요' },
      { source: 'request', id: 99, action: 'answer', answer: '없는 요청' },
    ],
  });
  assert.equal(res.status, 200);
  const results = res.data['results'] as Array<{ ok: boolean }>;
  assert.equal(results.length, 2);
  assert.equal(results[0]?.ok, true);
  assert.equal(results[1]?.ok, false);
  const row = s.db.prepare(`SELECT status FROM human_requests WHERE id = 2`).get() as { status: string };
  assert.equal(row.status, 'answered');
});

test('사람 대기 질문에 답하면 목표가 재개되고, 취소하면 개입함 항목이 정리된다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  s.db.prepare(`UPDATE goals SET status = 'waiting_human', factory_id = 'f1' WHERE id = 1`).run();
  s.db.prepare(`DELETE FROM human_requests WHERE id = 1`).run();
  const res = await authed(s, '/api/requests/2/answer', 'POST', { answer: '네, 넣으세요' });
  assert.equal(res.status, 200);
  assert.equal(getGoal(s.db, 1)?.status, 'planning');
  const openAfterAnswer = s.db
    .prepare(`SELECT COUNT(*) AS c FROM human_requests WHERE goal_id = 1 AND status = 'open'`)
    .get() as { c: number };
  assert.equal(openAfterAnswer.c, 0);
  s.db.prepare(`UPDATE goals SET status = 'waiting_human', factory_id = 'f1' WHERE id = 2`).run();
  s.db
    .prepare(
      `INSERT INTO human_requests (id, goal_id, kind, prompt, status) VALUES (10, 2, 'question', '확인 필요', 'open')`,
    )
    .run();
  const goal2 = getGoal(s.db, 2);
  assert.ok(goal2);
  setGoalStatus(s.db, goal2, 'cancel');
  assert.equal(getGoal(s.db, 2)?.status, 'cancelled');
  const openAfterCancel = s.db
    .prepare(`SELECT COUNT(*) AS c FROM human_requests WHERE goal_id = 2 AND status = 'open'`)
    .get() as { c: number };
  assert.equal(openAfterCancel.c, 0);
});

test('사용량·한도 화면: 일별 사용량과 한도 상태가 나온다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const res = await authed(s, '/api/usage', 'GET');
  assert.equal(res.status, 200);
  const data = res.data as {
    daily: Array<{ runs: number; cost_usd: number }>;
    accounts: Array<{ limit_status: string }>;
    budgets: Array<{ id: string; daily_budget_usd: number }>;
  };
  assert.equal(data.daily.length, 1);
  assert.equal(data.daily[0]?.runs, 1);
  assert.equal(data.daily[0]?.cost_usd, 0.5);
  assert.equal(data.accounts[0]?.limit_status, 'ok');
  assert.equal(data.budgets[0]?.daily_budget_usd, 10);
});

test('운영 화면: 호스트 상태와 백업·보관 버튼이 동작한다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const res = await authed(s, '/api/ops', 'GET');
  assert.equal(res.status, 200);
  const data = res.data as {
    node_version: string;
    db_size_bytes: number;
    transcript_quota: { quotaGb: number };
    backups: unknown[];
  };
  assert.equal(data.node_version, process.version);
  assert.ok(data.db_size_bytes > 0);
  assert.equal(data.transcript_quota.quotaGb, 20);
  const backup = await authed(s, '/api/ops/backup', 'POST', {});
  assert.equal(backup.status, 200);
  assert.equal((backup.data['pruned'] as unknown[]).length, 0);
  const ops2 = (await authed(s, '/api/ops', 'GET')).data as { backups: Array<{ name: string }> };
  assert.equal(ops2.backups.length, 1);
  assert.match(ops2.backups[0]?.name ?? '', /^factory-\d{8}\.db$/);
  const archived = await authed(s, '/api/ops/archive', 'POST', {});
  assert.equal(archived.status, 200);
});

test('템플릿: 만들고, 템플릿으로 목표를 등록하고, 지운다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const created = await authed(s, '/api/templates', 'POST', {
    title: 'README 템플릿',
    body: 'README를 고친다',
    repo_id: 1,
    priority: 2,
  });
  assert.equal(created.status, 201);
  const templateId = created.data['template_id'] as number;
  const used = await authed(s, `/api/templates/${templateId}/use`, 'POST', {});
  assert.equal(used.status, 201);
  const goal = s.db
    .prepare(`SELECT title, status FROM goals WHERE id = ?`)
    .get(used.data['goal_id'] as number) as { title: string; status: string };
  assert.equal(goal.title, 'README 템플릿');
  assert.equal(goal.status, 'queued');
  const deleted = await authed(s, `/api/templates/${templateId}`, 'DELETE');
  assert.equal(deleted.status, 200);
  const gone = await authed(s, `/api/templates/${templateId}`, 'GET');
  assert.equal(gone.status, 404);
});

test('첨부: 5MB 이하 파일을 올리고 다시 받는다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  const content = Buffer.from('첨부 내용', 'utf-8').toString('base64');
  const created = await authed(s, '/api/goals/1/attachments', 'POST', {
    name: 'note.txt',
    content_base64: content,
  });
  assert.equal(created.status, 201);
  const attId = created.data['attachment_id'] as number;
  const list = await authed(s, '/api/goals/1/attachments', 'GET');
  const listed = list.data as { attachments: Array<{ name: string }> };
  assert.equal(listed.attachments.length, 1);
  assert.equal(listed.attachments[0]?.name, 'note.txt');
  const got = await authed(s, `/api/goals/1/attachments/${attId}`, 'GET');
  assert.equal(got.status, 200);
  const data = got.data as { content_base64: string };
  assert.equal(Buffer.from(data.content_base64, 'base64').toString('utf-8'), '첨부 내용');
  const dup = await authed(s, '/api/goals/1/attachments', 'POST', { name: 'note.txt', content_base64: content });
  assert.equal(dup.data['name'], 'note-2.txt');
  const big = JSON.stringify({ name: 'big.jpg', content_base64: Buffer.alloc(3 * 1024 * 1024, 1).toString('base64') });
  const large = await authed(s, '/api/goals/1/attachments', 'POST', JSON.parse(big) as Record<string, unknown>);
  assert.equal(large.status, 201);
  const anonymous = await fetch(`${s.base}/api/goals/1/attachments`, { method: 'POST', body: big }).then((res) => res.status, () => 0);
  assert.notEqual(anonymous, 201);
  const bad = await authed(s, '/api/goals/1/attachments', 'POST', {
    name: '../escape.txt',
    content_base64: content,
  });
  assert.equal(bad.status, 400);
});

test('원문 수동 정리: 보관된 원문을 지우고 메타데이터는 남긴다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  s.db.prepare(
    `INSERT INTO runs (id, goal_id, role, factory_id, claude_account_id, trigger, started_at, ended_at, transcript_state)
     VALUES (2, 3, 'implement', 'f1', 1, 'start', datetime('now', '-2 days'), datetime('now', '-2 days'), 'hot')`,
  ).run();
  storeRunMessage(s.db, 2, 1, { type: 'assistant', body: { text: 'done' } });
  const archived = archiveRun(s.db, 2, s.transcriptsDir, Date.now());
  assert.equal(archived.ok, true);
  const gzPath = path.join(s.transcriptsDir, archived.path as string);
  assert.equal(fs.existsSync(gzPath), true);
  const purged = await authed(s, '/api/transcripts/purge', 'POST', { before: new Date().toISOString() });
  assert.equal(purged.status, 200);
  assert.equal(purged.data['purged'], 1);
  assert.equal(fs.existsSync(gzPath), false);
  const row = s.db
    .prepare(`SELECT transcript_state, transcript_path FROM runs WHERE id = 2`)
    .get() as { transcript_state: string; transcript_path: string | null };
  assert.equal(row.transcript_state, 'missing');
  assert.equal(row.transcript_path, null);
  const control = s.db
    .prepare(`SELECT action, applied_at FROM controls WHERE action = 'purge_transcripts'`)
    .get() as { action: string; applied_at: string | null };
  assert.equal(control.action, 'purge_transcripts');
  assert.notEqual(control.applied_at, null);
});

test('knowledge 수정: proposed인 지식만 고칠 수 있다', async (t) => {
  const s = await makeServer();
  t.after(() => s.close());
  s.db.prepare(
    `INSERT INTO knowledge (id, scope, title, body, status) VALUES (1, 'global', '옛 교훈', '본문', 'proposed')`,
  ).run();
  const edited = await authed(s, '/api/knowledge/1', 'PATCH', { title: '새 교훈' });
  assert.equal(edited.status, 200);
  const row = s.db.prepare(`SELECT title FROM knowledge WHERE id = 1`).get() as { title: string };
  assert.equal(row.title, '새 교훈');
});
