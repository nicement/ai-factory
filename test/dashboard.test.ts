import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { createWebServer, bootstrapOperatorToken } from '../app/web/server.ts';
import { setOperatorToken, clearLoginAttempts } from '../app/web/auth.ts';
import { storeRunMessage } from '../app/daemon/run_messages.ts';
import type { Server } from 'node:http';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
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

interface TestServer {
  db: DatabaseSync;
  server: Server;
  base: string;
  cookies: string;
  csrf: string;
  dir: string;
  attachmentsDir: string;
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
}

async function makeServer(): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-web-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  seedBase(db);
  const attachmentsDir = path.join(dir, 'attachments');
  const server = createWebServer(db, path.join(dir, 'transcripts'), {
    dbPath: path.join(dir, 'test.db'),
    attachmentsDir,
    backupsDir: path.join(dir, 'backups'),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('server did not listen');
  const base = `http://127.0.0.1:${address.port}`;
  clearLoginAttempts();
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: 'owner', token: 'test-token' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookies = loginRes.headers.getSetCookie();
  const pairs: string[] = [];
  let csrf = '';
  for (const cookie of setCookies) {
    const pair = cookie.split(';')[0] as string;
    pairs.push(pair);
    if (pair.startsWith('factory_csrf=')) csrf = decodeURIComponent(pair.slice('factory_csrf='.length));
  }
  const cookies = pairs.join('; ');
  return {
    db,
    server,
    base,
    cookies,
    csrf,
    dir,
    attachmentsDir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function loginAs(
  t: TestServer,
  login: string,
  token: string,
): Promise<{ status: number; cookies: string; csrf: string }> {
  const res = await fetch(`${t.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login, token }),
  });
  const pairs: string[] = [];
  let csrf = '';
  for (const cookie of res.headers.getSetCookie()) {
    const pair = cookie.split(';')[0] as string;
    pairs.push(pair);
    if (pair.startsWith('factory_csrf=')) csrf = decodeURIComponent(pair.slice('factory_csrf='.length));
  }
  return { status: res.status, cookies: pairs.join('; '), csrf };
}

async function get(
  t: TestServer,
  path: string,
): Promise<{ status: number; data: Record<string, unknown>; text: string }> {
  const res = await fetch(`${t.base}${path}`, { headers: { Cookie: t.cookies } });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return { status: res.status, data, text };
}

async function authed(
  t: TestServer,
  path: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown>; text: string }> {
  const res = await fetch(`${t.base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Cookie: t.cookies,
      'x-csrf-token': t.csrf,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return { status: res.status, data, text };
}

function seedPlanReviewGoal(db: DatabaseSync, goalId = 1): { planId: number; runId: number } {
  db.prepare(
    `INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status)
     VALUES (?, 'f1', 1, 'README 한 줄 수정', 'README.md 마지막 줄에 한 줄을 추가한다', 1, 'plan_review')`,
  ).run(goalId);
  const runRow = db
    .prepare(
      `INSERT INTO runs (goal_id, role, factory_id, claude_account_id, trigger, account_verified)
       VALUES (?, 'planner', 'f1', 1, 'start', 1)`,
    )
    .run(goalId);
  const runId = Number(runRow.lastInsertRowid);
  const planRow = db
    .prepare(
      `INSERT INTO plans (goal_id, version, summary, body, run_id, status)
       VALUES (?, 1, ?, ?, ?, 'proposed')`,
    )
    .run(goalId, PLAN_DRAFT.summary, JSON.stringify(PLAN_DRAFT), runId);
  const planId = Number(planRow.lastInsertRowid);
  db.prepare(
    `INSERT INTO human_requests (goal_id, kind, prompt, plan_id, created_run_id)
     VALUES (?, 'plan_approval', ?, ?, ?)`,
  ).run(goalId, PLAN_DRAFT.summary, planId, runId);
  return { planId, runId };
}

test('대시보드 메인 페이지가 200을 주고 CSRF 쿠키를 심는다', async () => {
  const t = await makeServer();
  try {
    const res = await fetch(`${t.base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    const text = await res.text();
    assert.match(text, /AI factory/);
    assert.match(text, /개입함/);
    assert.ok(!text.includes('fab-nav'));
    const cookies = res.headers.getSetCookie().join('; ');
    assert.match(cookies, /factory_csrf=/);
  } finally {
    await t.close();
  }
});

test('개요는 공장·계정·주의 개수를 돌려준다', async () => {
  const t = await makeServer();
  try {
    t.db
      .prepare(
        `INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status)
         VALUES (1, 'f1', 1, '실행 중 목표', '본문', 1, 'running')`,
      )
      .run();
    const res = await fetch(`${t.base}/api/overview`, { headers: { Cookie: t.cookies } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    const data = (await res.json()) as {
      attention: { total: number };
      factories: Array<{ id: string }>;
      accounts: Array<{ display_name: string }>;
      goals_by_status: Record<string, number>;
      fleet: Array<{ id: number; title: string; status: string }>;
    };
    assert.equal(data.attention.total, 0);
    assert.equal(data.factories.length, 1);
    assert.equal(data.factories[0]?.id, 'f1');
    assert.equal(data.accounts[0]?.display_name, 'owner');
    assert.deepEqual(data.goals_by_status, { running: 1 });
    assert.equal(data.fleet.length, 1);
    assert.equal(data.fleet[0]?.title, '실행 중 목표');
  } finally {
    await t.close();
  }
});

test('로그인 없이 쓰면 401, 로그인하면 목표를 등록하고 queued가 된다', async () => {
  const t = await makeServer();
  try {
    const noAuth = await fetch(`${t.base}/api/goals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'x', body: 'y', repo_id: 1 }),
    });
    assert.equal(noAuth.status, 401);
    const created = await authed(t, '/api/goals', 'POST', {
      title: 'README 한 줄 수정',
      body: 'README.md 마지막 줄에 한 줄을 추가한다',
      repo_id: 1,
      priority: 2,
    });
    assert.equal(created.status, 201);
    assert.equal(created.data['status'], 'queued');
    const goalId = created.data['goal_id'] as number;
    const goal = t.db
      .prepare(`SELECT status, priority, created_by FROM goals WHERE id = ?`)
      .get(goalId) as { status: string; priority: number; created_by: number };
    assert.equal(goal.status, 'queued');
    assert.equal(goal.priority, 2);
    assert.equal(goal.created_by, 1);
    const event = t.db
      .prepare(`SELECT actor_type, kind FROM events WHERE goal_id = ? AND kind = 'goal_register'`)
      .get(goalId) as { actor_type: string; kind: string } | undefined;
    assert.equal(event?.actor_type, 'human');
    const listed = await get(t, '/api/goals?status=queued');
    const listedData = listed.data as { goals: Array<{ id: number }> };
    assert.equal(listedData.goals.length, 1);
    const filtered = await get(t, '/api/goals?status=queued&factory=f2');
    const filteredData = filtered.data as { goals: Array<unknown> };
    assert.equal(filteredData.goals.length, 0);
  } finally {
    await t.close();
  }
});

test('목표 등록에 본문이 없으면 400, 제목이 없으면 첫 줄로 정하고, 없는 레포면 400', async () => {
  const t = await makeServer();
  try {
    const missing = await authed(t, '/api/goals', 'POST', { title: 'x', repo_id: 1 });
    assert.equal(missing.status, 400);
    const untitled = await authed(t, '/api/goals', 'POST', { body: '검색을 빠르게 해줘. 결과는 같아야 해.\n자세한 설명', repo_id: 1 });
    assert.equal(untitled.status, 201);
    assert.equal(untitled.data['title'], '검색을 빠르게 해줘');
    const repos = (await get(t, '/api/repos')).data['repos'] as Array<{ id: number; last_goal_at: string | null }>;
    assert.ok(repos.find((repo) => repo.id === 1)?.last_goal_at);
    const badRepo = await authed(t, '/api/goals', 'POST', { title: 'x', body: 'y', repo_id: 99 });
    assert.equal(badRepo.status, 400);
  } finally {
    await t.close();
  }
});

test('개입함은 계획 승인·질문·막힘만 합치고 knowledge는 주의 개수에서 제외한다', async () => {
  const t = await makeServer();
  try {
    const { planId } = seedPlanReviewGoal(t.db);
    t.db.prepare(
      `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'question', '이 줄을 어디에 넣을까?')`,
    ).run();
    const runRow = t.db
      .prepare(
        `INSERT INTO runs (goal_id, role, factory_id, trigger) VALUES (1, 'implement', 'f1', 'start')`,
      )
      .run();
    const taskRow = t.db
      .prepare(
        `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract) VALUES (1, ?, 'readme-line', 'implement', 'README 한 줄 추가', '{}')`,
      )
      .run(planId);
    t.db.prepare(
      `INSERT INTO blocks (task_id, goal_id, topic, detail, run_id) VALUES (?, 1, 'scope_out', '범위 밖 작업이 필요하다', ?)`,
    ).run(Number(taskRow.lastInsertRowid), Number(runRow.lastInsertRowid));
    t.db.prepare(
      `INSERT INTO knowledge (scope, title, body, source_goal_id) VALUES ('global', 'README 규칙', 'README는 한 줄씩만 바꾼다', 1)`,
    ).run();
    const attention = await get(t, '/api/attention');
    const attentionData = attention.data as {
      total: number;
      plan_approval: number;
      question: number;
      block: number;
      knowledge: number;
      oldest_open_at: string | null;
    };
    assert.equal(attentionData.plan_approval, 1);
    assert.equal(attentionData.question, 1);
    assert.equal(attentionData.block, 1);
    assert.equal(attentionData.knowledge, 1);
    assert.equal(attentionData.total, 3);
    assert.ok(attentionData.oldest_open_at);
    const inbox = await get(t, '/api/inbox');
    const inboxData = inbox.data as {
      items: Array<{ kind: string; source: string }>;
      total: number;
      counts: Record<string, number>;
    };
    assert.equal(inboxData.total, 3);
    assert.deepEqual(inboxData.counts, {
      total: 3,
      plan_approval: 1,
      question: 1,
      block: 1,
      merge_ready: 0,
      account_mismatch: 0,
    });
    const kinds = inboxData.items.map((i) => i.kind).sort();
    assert.deepEqual(kinds, ['block', 'plan_approval', 'question']);
    const filtered = await get(t, '/api/inbox?kind=question');
    const filteredData = filtered.data as {
      items: Array<{ kind: string }>;
      total: number;
      counts: Record<string, number>;
    };
    assert.equal(filteredData.items.length, 1);
    assert.equal(filteredData.items[0]?.kind, 'question');
    assert.equal(filteredData.total, 1);
    assert.equal(filteredData.counts['total'], 3);
    assert.equal(filteredData.counts['block'], 1);
  } finally {
    await t.close();
  }
});

test('계획을 승인하면 goal이 running이 되고 task와 decision이 생긴다', async () => {
  const t = await makeServer();
  try {
    const { planId } = seedPlanReviewGoal(t.db);
    const planBefore = await get(t, `/api/plans/${planId}`);
    const planData = planBefore.data as {
      plan: { status: string };
      validation: string[];
    };
    assert.equal(planData.plan.status, 'proposed');
    assert.deepEqual(planData.validation, []);
    const approved = await authed(t, `/api/plans/${planId}/approve`, 'POST', {});
    assert.equal(approved.status, 200);
    const plan = t.db
      .prepare(`SELECT status, decided_by FROM plans WHERE id = ?`)
      .get(planId) as { status: string; decided_by: number };
    assert.equal(plan.status, 'approved');
    assert.equal(plan.decided_by, 1);
    const goal = t.db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string };
    assert.equal(goal.status, 'running');
    const tasks = t.db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE goal_id = 1`).get() as { c: number };
    assert.equal(tasks.c, 1);
    const decisions = t.db.prepare(`SELECT COUNT(*) AS c FROM decisions WHERE goal_id = 1`).get() as { c: number };
    assert.equal(decisions.c, 1);
    const request = t.db
      .prepare(`SELECT status, answer, answered_by FROM human_requests WHERE plan_id = ?`)
      .get(planId) as { status: string; answer: string; answered_by: number };
    assert.equal(request.status, 'answered');
    assert.equal(request.answer, 'approved');
    assert.equal(request.answered_by, 1);
    const again = await authed(t, `/api/plans/${planId}/approve`, 'POST', {});
    assert.equal(again.status, 400);
  } finally {
    await t.close();
  }
});

test('계획을 반려하면 planning으로 돌아가고 plan이 rejected가 된다', async () => {
  const t = await makeServer();
  try {
    const { planId } = seedPlanReviewGoal(t.db);
    const rejected = await authed(t, `/api/plans/${planId}/reject`, 'POST', { note: '범위가 넓다' });
    assert.equal(rejected.status, 200);
    const plan = t.db
      .prepare(`SELECT status, decided_note FROM plans WHERE id = ?`)
      .get(planId) as { status: string; decided_note: string };
    assert.equal(plan.status, 'rejected');
    assert.equal(plan.decided_note, '범위가 넓다');
    const goal = t.db.prepare(`SELECT status FROM goals WHERE id = 1`).get() as { status: string };
    assert.equal(goal.status, 'planning');
    const tasks = t.db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE goal_id = 1`).get() as { c: number };
    assert.equal(tasks.c, 0);
  } finally {
    await t.close();
  }
});

test('질문에는 답변하고 계획 승인 요청에는 답변 API를 쓰지 못한다', async () => {
  const t = await makeServer();
  try {
    const { planId } = seedPlanReviewGoal(t.db);
    const questionRow = t.db
      .prepare(`INSERT INTO human_requests (goal_id, kind, prompt) VALUES (1, 'question', '어디에 넣을까?')`)
      .run();
    const questionId = Number(questionRow.lastInsertRowid);
    const answered = await authed(t, `/api/requests/${questionId}/answer`, 'POST', { answer: '마지막 줄' });
    assert.equal(answered.status, 200);
    const row = t.db
      .prepare(`SELECT status, answer FROM human_requests WHERE id = ?`)
      .get(questionId) as { status: string; answer: string };
    assert.equal(row.status, 'answered');
    assert.equal(row.answer, '마지막 줄');
    const planRequest = t.db
      .prepare(`SELECT id FROM human_requests WHERE plan_id = ?`)
      .get(planId) as { id: number };
    const blocked = await authed(t, `/api/requests/${planRequest.id}/answer`, 'POST', { answer: 'ok' });
    assert.equal(blocked.status, 400);
  } finally {
    await t.close();
  }
});

test('run 원문은 가려진 채로 보이고 비밀은 남지 않는다', async () => {
  const t = await makeServer();
  try {
    seedPlanReviewGoal(t.db);
    const runRow = t.db
      .prepare(
        `INSERT INTO runs (goal_id, role, factory_id, claude_account_id, trigger, account_verified)
         VALUES (1, 'implement', 'f1', 1, 'start', 1)`,
      )
      .run();
    const runId = Number(runRow.lastInsertRowid);
    storeRunMessage(t.db, runId, 0, {
      type: 'assistant',
      body: { text: 'token sk-ant-abcdefghij1234567890 here' },
    });
    storeRunMessage(t.db, runId, 1, { type: 'result', body: { text: 'done' } });
    const res = await get(t, `/api/runs/${runId}`);
    assert.equal(res.status, 200);
    const runData = res.data as { run: { role: string; stored_messages: number } };
    assert.equal(runData.run.role, 'implement');
    assert.equal(runData.run.stored_messages, 2);
    const messages = await get(t, `/api/runs/${runId}/messages`);
    const messagesData = messages.data as {
      messages: Array<{ seq: number; body: string }>;
    };
    assert.equal(messagesData.messages.length, 2);
    assert.equal(messagesData.messages[0]?.seq, 0);
    assert.doesNotMatch(messagesData.messages[0]?.body ?? '', /sk-ant-abcdefghij/);
    const paged = await get(t, `/api/runs/${runId}/messages?after=0`);
    const pagedData = paged.data as { messages: Array<{ seq: number }> };
    assert.equal(pagedData.messages.length, 1);
    assert.equal(pagedData.messages[0]?.seq, 1);
  } finally {
    await t.close();
  }
});

test('계정 사용량은 뷰에서 일별로 나온다', async () => {
  const t = await makeServer();
  try {
    t.db.prepare(
      `INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status)
       VALUES (1, 'f1', 1, 't', 'b', 1, 'running')`,
    ).run();
    t.db.prepare(
      `INSERT INTO runs (goal_id, role, factory_id, claude_account_id, trigger, cost_usd, cost_source, input_tokens, output_tokens)
       VALUES (1, 'implement', 'f1', 1, 'start', 0.05, 'first', 100, 50)`,
    ).run();
    const res = await get(t, '/api/accounts/1/usage');
    assert.equal(res.status, 200);
    const data = res.data as { usage: Array<{ runs: number; cost_usd: number }> };
    assert.equal(data.usage.length, 1);
    assert.equal(data.usage[0]?.runs, 1);
    assert.equal(data.usage[0]?.cost_usd, 0.05);
    const byFactory = await get(t, '/api/accounts/1/usage?group=factory');
    const byFactoryData = byFactory.data as { usage: Array<{ factory_id: string }> };
    assert.equal(byFactoryData.usage[0]?.factory_id, 'f1');
    const missing = await get(t, '/api/accounts/99/usage');
    assert.equal(missing.status, 404);
  } finally {
    await t.close();
  }
});

test('SSE 스트림은 attention 이벤트를 바로 보낸다', async () => {
  const t = await makeServer();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${t.base}/api/stream?after=0`, {
        signal: controller.signal,
        headers: { Cookie: t.cookies },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
      const reader = res.body?.getReader();
      assert.ok(reader);
      const { value } = await reader.read();
      const text = new TextDecoder().decode(value);
      assert.match(text, /event: attention/);
      assert.match(text, /"total":0/);
      reader.cancel();
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await t.close();
  }
});

test('CSRF 토큰이 없으면 쓰기가 403이 되고 규칙을 끄고 켤 수 있다', async () => {
  const t = await makeServer();
  try {
    const noCsrf = await fetch(`${t.base}/api/rules/1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: t.cookies },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(noCsrf.status, 403);
    const off = await authed(t, '/api/rules/1', 'PATCH', { enabled: false });
    assert.equal(off.status, 200);
    const rule = t.db.prepare(`SELECT enabled FROM rules WHERE id = 1`).get() as { enabled: number };
    assert.equal(rule.enabled, 0);
    const on = await authed(t, '/api/rules/1', 'PATCH', { enabled: true });
    assert.equal(on.status, 200);
    const ruleOn = t.db.prepare(`SELECT enabled FROM rules WHERE id = 1`).get() as { enabled: number };
    assert.equal(ruleOn.enabled, 1);
  } finally {
    await t.close();
  }
});

test('목표 제어는 controls 행으로 기록되고 사람 이벤트가 남는다', async () => {
  const t = await makeServer();
  try {
    const created = await authed(t, '/api/goals', 'POST', { title: 't', body: 'b', repo_id: 1 });
    const goalId = created.data['goal_id'] as number;
    const controlled = await authed(t, `/api/goals/${goalId}/controls`, 'POST', { action: 'pause' });
    assert.equal(controlled.status, 201);
    const control = t.db
      .prepare(`SELECT action, requested_by FROM controls WHERE goal_id = ?`)
      .get(goalId) as { action: string; requested_by: number };
    assert.equal(control.action, 'pause');
    assert.equal(control.requested_by, 1);
    const bad = await authed(t, `/api/goals/${goalId}/controls`, 'POST', { action: 'fly' });
    assert.equal(bad.status, 400);
    const resumeMissing = await authed(t, `/api/goals/${goalId}/controls`, 'POST', { action: 'resume' });
    assert.equal(resumeMissing.status, 400);
  } finally {
    await t.close();
  }
});

test('읽기 API와 SSE는 로그인 없이 401, 로그인하면 200', async () => {
  const t = await makeServer();
  try {
    const overview = await fetch(`${t.base}/api/overview`);
    assert.equal(overview.status, 401);
    const stream = await fetch(`${t.base}/api/stream?after=0`);
    assert.equal(stream.status, 401);
    await stream.text().catch(() => undefined);
    const authedOverview = await get(t, '/api/overview');
    assert.equal(authedOverview.status, 200);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const authedStream = await fetch(`${t.base}/api/stream?after=0`, {
        signal: controller.signal,
        headers: { Cookie: t.cookies },
      });
      assert.equal(authedStream.status, 200);
      const reader = authedStream.body?.getReader();
      assert.ok(reader);
      const { value } = await reader.read();
      assert.match(new TextDecoder().decode(value), /event: attention/);
      reader.cancel();
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await t.close();
  }
});

test('auth 상태는 쿠키 없으면 logged_in false, 있으면 true와 login을 준다', async () => {
  const t = await makeServer();
  try {
    const loggedOut = await fetch(`${t.base}/api/auth/status`);
    assert.equal(loggedOut.status, 200);
    assert.equal((await loggedOut.json() as Record<string, unknown>)['logged_in'], false);
    const loggedIn = await get(t, '/api/auth/status');
    assert.equal(loggedIn.status, 200);
    assert.equal(loggedIn.data['logged_in'], true);
    assert.equal(loggedIn.data['login'], 'owner');
  } finally {
    await t.close();
  }
});

test('viewer는 읽기만 되고 쓰기는 모두 owner만 된다', async () => {
  const t = await makeServer();
  try {
    const created = await authed(t, '/api/operators', 'POST', {
      login: 'viewer1',
      display_name: 'Viewer One',
      role: 'viewer',
    });
    assert.equal(created.status, 201);
    const viewerId = created.data['operator_id'] as number;
    const rotated = await authed(t, `/api/operators/${viewerId}/token`, 'POST', {});
    assert.equal(rotated.status, 200);
    const viewerToken = rotated.data['token'] as string;
    assert.equal(typeof viewerToken, 'string');
    assert.ok(viewerToken.length >= 32);
    const viewerLogin = await loginAs(t, 'viewer1', viewerToken);
    assert.equal(viewerLogin.status, 200);
    const asViewer = async (path: string, method: string, body?: unknown) => {
      const res = await fetch(`${t.base}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Cookie: viewerLogin.cookies,
          'x-csrf-token': viewerLogin.csrf,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return res.status;
    };
    assert.equal(await asViewer('/api/settings', 'PATCH', { settings: { factory2_enabled: 'true' } }), 403);
    assert.equal(
      await asViewer('/api/operators', 'POST', { login: 'x', display_name: 'X', role: 'viewer' }),
      403,
    );
    assert.equal(await asViewer('/api/ops/backup', 'POST', {}), 403);
    assert.equal(await asViewer('/api/transcripts/purge', 'POST', { before: '2026-01-01' }), 403);
    assert.equal(await asViewer('/api/rules/1', 'PATCH', { enabled: false }), 403);
    assert.equal(await asViewer('/api/plans/1/approve', 'POST', {}), 403);
    assert.equal(await asViewer('/api/goals', 'POST', { title: 't', body: 'b', repo_id: 1 }), 403);
    assert.equal(await asViewer('/api/update', 'POST', {}), 403);
    assert.equal(await asViewer('/api/goals', 'GET'), 200);
    const loggedIn = await loginAs(t, 'viewer1', viewerToken);
    assert.equal(loggedIn.status, 200);
    t.db.prepare(`UPDATE operators SET token_set_at = datetime('now', '-31 days') WHERE id = ?`).run(viewerId);
    assert.equal(await asViewer('/api/goals', 'GET'), 401);
    assert.equal((await loginAs(t, 'viewer1', viewerToken)).status, 401);
  } finally {
    await t.close();
  }
});

test('모델 프로파일: 다섯 키를 프리셋으로 바꾸면 profile이 바뀌고 custom이 된다', async () => {
  const t = await makeServer();
  try {
    const before = await get(t, '/api/settings');
    assert.equal(before.data['model_profile'], 'balanced');
    const presets = before.data['model_presets'] as Record<string, Record<string, string>>;
    assert.equal(presets['quality']['planner'], 'opus');
    assert.equal(presets['quality']['implement'], 'opus');
    assert.equal(presets['quality']['fix'], 'sonnet');
    assert.equal(presets['quality']['review'], 'opus');
    assert.equal(presets['quality']['verify'], 'sonnet');
    assert.equal(presets['savings']['implement'], 'haiku');
    assert.equal(presets['savings']['review'], 'sonnet');
    const quality = await authed(t, '/api/settings', 'PATCH', { settings: {
      model_planner: 'opus', model_implement: 'opus', model_fix: 'sonnet', model_review: 'opus', model_verify: 'sonnet',
    } });
    assert.equal(quality.status, 200);
    const afterQuality = await get(t, '/api/settings');
    assert.equal(afterQuality.data['model_profile'], 'quality');
    const savings = await authed(t, '/api/settings', 'PATCH', { settings: {
      model_planner: 'sonnet', model_implement: 'haiku', model_fix: 'haiku', model_review: 'sonnet', model_verify: 'haiku',
    } });
    assert.equal(savings.status, 200);
    const afterSavings = await get(t, '/api/settings');
    assert.equal(afterSavings.data['model_profile'], 'savings');
    const custom = await authed(t, '/api/settings', 'PATCH', { settings: { model_fix: 'opus' } });
    assert.equal(custom.status, 200);
    const afterCustom = await get(t, '/api/settings');
    assert.equal(afterCustom.data['model_profile'], 'custom');
  } finally {
    await t.close();
  }
});

test('모델 설정은 대시보드에서 바꾸고 잘못된 값은 400으로 거부된다', async () => {
  const t = await makeServer();
  try {
    const saved = await authed(t, '/api/settings', 'PATCH', { settings: { model_fix: 'opus' } });
    assert.equal(saved.status, 200);
    const after = await get(t, '/api/settings');
    assert.equal((after.data['settings'] as Record<string, string>)['model_fix'], 'opus');
    assert.equal((after.data['settings'] as Record<string, string>)['model_planner'], 'sonnet');
    assert.equal(after.data['model_profile'], 'custom');
    assert.deepEqual((after.data['stored_keys'] as string[]).includes('model_fix'), true);
    const bad = await authed(t, '/api/settings', 'PATCH', { settings: { model_fix: 'gpt-5' } });
    assert.equal(bad.status, 400);
    const unchanged = await get(t, '/api/settings');
    assert.equal((unchanged.data['settings'] as Record<string, string>)['model_fix'], 'opus');
  } finally {
    await t.close();
  }
});

test('짧은 FACTORY_OPERATOR_TOKEN은 시작 시 거부된다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-web-token-test-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    assert.throws(
      () => bootstrapOperatorToken(db, { FACTORY_OPERATOR_TOKEN: 'too-short' }),
      /at least 32 characters/,
    );
    assert.equal(
      bootstrapOperatorToken(db, { FACTORY_OPERATOR_TOKEN: 'a'.repeat(32) }),
      true,
    );
    const row = db.prepare(`SELECT token_hash, token_salt FROM operators WHERE id = 1`).get() as {
      token_hash: string | null;
      token_salt: string | null;
    };
    assert.ok(row.token_hash && row.token_hash.length === 128);
    assert.ok(row.token_salt && row.token_salt.length === 32);
    assert.equal(bootstrapOperatorToken(db, { FACTORY_OPERATOR_TOKEN: 'b'.repeat(32) }), true);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('운영자 행이 없는 새 DB에서도 토큰 부트스트랩이 owner를 만든다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-web-token-fresh-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    assert.equal(bootstrapOperatorToken(db, { FACTORY_OPERATOR_TOKEN: 'c'.repeat(32) }), true);
    const row = db.prepare(`SELECT login, role, token_hash FROM operators`).get() as {
      login: string;
      role: string;
      token_hash: string | null;
    };
    assert.equal(row.login, 'owner');
    assert.equal(row.role, 'owner');
    assert.ok(row.token_hash);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('토큰을 교체하면 이전 토큰은 로그인이 안 되고 새 토큰은 된다', async () => {
  const t = await makeServer();
  try {
    const before = await loginAs(t, 'owner', 'test-token');
    assert.equal(before.status, 200);
    assert.match(
      (await fetch(`${t.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'owner', token: 'test-token' }),
      })).headers.getSetCookie().join('; '),
      /factory_operator=[^;]+;.*Max-Age=2592000/,
    );
    const rotated = await authed(t, '/api/operators/1/token', 'POST', {});
    assert.equal(rotated.status, 200);
    const newToken = rotated.data['token'] as string;
    assert.notEqual(newToken, 'test-token');
    const oldLogin = await loginAs(t, 'owner', 'test-token');
    assert.equal(oldLogin.status, 401);
    const newLogin = await loginAs(t, 'owner', newToken);
    assert.equal(newLogin.status, 200);
    const ops = await get(t, '/api/operators');
    assert.equal(ops.status, 401);
    const opsAuthed = await fetch(`${t.base}/api/operators`, {
      headers: { Cookie: newLogin.cookies },
    });
    assert.equal(opsAuthed.status, 200);
    const opsData = (await opsAuthed.json()) as {
      operators: Array<{ login: string; token_expires_in_days: number | null }>;
    };
    assert.equal(opsData.operators[0]?.token_expires_in_days, 30);
  } finally {
    await t.close();
  }
});

test('로그인 6번 연속 실패하면 제한된다', async () => {
  const t = await makeServer();
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const attempt = await loginAs(t, 'owner', 'wrong-token');
      statuses.push(attempt.status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  } finally {
    clearLoginAttempts();
    await t.close();
  }
});

test('로그아웃은 CSRF 없이 403, CSRF와 함께 200', async () => {
  const t = await makeServer();
  try {
    const noCsrf = await fetch(`${t.base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: t.cookies },
    });
    assert.equal(noCsrf.status, 403);
    const withCsrf = await fetch(`${t.base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: t.cookies, 'x-csrf-token': t.csrf },
    });
    assert.equal(withCsrf.status, 200);
  } finally {
    await t.close();
  }
});

test('첨부 삭제는 CSRF와 함께 DELETE로 되고 없으면 403', async () => {
  const t = await makeServer();
  try {
    const created = await authed(t, '/api/goals', 'POST', { title: 't', body: 'b', repo_id: 1 });
    const goalId = created.data['goal_id'] as number;
    const att = await authed(t, `/api/goals/${goalId}/attachments`, 'POST', {
      name: 'note.txt',
      content_base64: Buffer.from('hello').toString('base64'),
    });
    assert.equal(att.status, 201);
    const attId = att.data['attachment_id'] as number;
    const noCsrf = await fetch(`${t.base}/api/goals/${goalId}/attachments/${attId}`, {
      method: 'DELETE',
      headers: { Cookie: t.cookies },
    });
    assert.equal(noCsrf.status, 403);
    const deleted = await authed(t, `/api/goals/${goalId}/attachments/${attId}`, 'DELETE');
    assert.equal(deleted.status, 200);
    const gone = await get(t, `/api/goals/${goalId}/attachments/${attId}`);
    assert.equal(gone.status, 404);
  } finally {
    await t.close();
  }
});

test('DB의 첨부 이름이 경로 탈출이면 읽기와 삭제가 거부된다', async () => {
  const t = await makeServer();
  try {
    const created = await authed(t, '/api/goals', 'POST', { title: 't', body: 'b', repo_id: 1 });
    const goalId = created.data['goal_id'] as number;
    const outside = path.join(t.dir, 'outside.txt');
    fs.writeFileSync(outside, 'do-not-touch');
    const row = t.db
      .prepare(`INSERT INTO goal_attachments (goal_id, name, size_bytes, created_by) VALUES (?, ?, ?, ?)`)
      .run(goalId, '../../etc/passwd', 1, 1);
    const attId = Number(row.lastInsertRowid);
    const read = await get(t, `/api/goals/${goalId}/attachments/${attId}`);
    assert.equal(read.status, 400);
    const deleted = await authed(t, `/api/goals/${goalId}/attachments/${attId}`, 'DELETE');
    assert.equal(deleted.status, 400);
    assert.equal(fs.readFileSync(outside, 'utf-8'), 'do-not-touch');
    const stillThere = t.db
      .prepare(`SELECT COUNT(*) AS c FROM goal_attachments WHERE id = ?`)
      .get(attId) as { c: number };
    assert.equal(stillThere.c, 1);
  } finally {
    await t.close();
  }
});

test('깨진 % 쿠키는 요청을 죽이지 않고 401이 된다', async () => {
  const t = await makeServer();
  try {
    const res = await fetch(`${t.base}/api/overview`, {
      headers: { Cookie: 'factory_operator=%E0%A4%A' },
    });
    assert.equal(res.status, 401);
  } finally {
    await t.close();
  }
});

test('500 응답은 내부 경로를 노출하지 않고 generic 오류만 준다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-web-500-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = openDatabase(dbPath);
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  seedBase(db);
  db.close();
  const server = createWebServer(db);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (typeof address !== 'object' || address === null) throw new Error('server did not listen');
    const res = await fetch(`http://127.0.0.1:${address.port}/api/overview`, {
      headers: { Cookie: 'factory_operator=test-token' },
    });
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.match(text, /internal error/);
    assert.doesNotMatch(text, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(text, /factory\.db|sqlite/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('계정 로그인 만료 3일 전이면 개요에 일수가 나오고 경고 문구가 있다', async () => {
  const t = await makeServer();
  try {
    const expires = new Date(Date.now() + 3 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    t.db.prepare(`UPDATE claude_accounts SET login_expires_at = ? WHERE id = 1`).run(expires);
    const overview = await get(t, '/api/overview');
    assert.equal(overview.status, 200);
    const accounts = overview.data['accounts'] as Array<{ login_expires_in_days: number | null }>;
    assert.equal(accounts[0]?.login_expires_in_days, 3);
    const list = await get(t, '/api/accounts');
    assert.equal(list.status, 200);
    const listed = list.data['accounts'] as Array<{ login_expires_in_days: number | null }>;
    assert.equal(listed[0]?.login_expires_in_days, 3);
    const html = fs.readFileSync(
      new URL('../app/web/public/index.html', import.meta.url),
      'utf-8',
    );
    assert.match(html, /expiry-warn/);
    const js = fs.readFileSync(new URL('../app/web/public/util.js', import.meta.url), 'utf-8') +
      fs.readFileSync(new URL('../app/web/public/app.js', import.meta.url), 'utf-8');
    assert.match(js, /login_expires_in_days/);
    assert.match(js, /일 남음/);
    const appJs = await fetch(`${t.base}/app.js`);
    assert.equal(appJs.status, 200);
    assert.match(appJs.headers.get('content-type') ?? '', /javascript/);
    const appJsText = await appJs.text();
    assert.match(appJsText, /login_expires_in_days/);
  } finally {
    await t.close();
  }
});

test('B12: unauthenticated read returns 401, wrong token login fails', async () => {
  const t = await makeServer();
  try {
    const anon = await fetch(`${t.base}/api/overview`);
    assert.equal(anon.status, 401);
    const stream = await fetch(`${t.base}/api/stream`);
    assert.equal(stream.status, 401);
    await stream.text();
    const bad = await loginAs(t, 'owner', 'wrong-token');
    assert.equal(bad.status, 401);
    const good = await get(t, '/api/overview');
    assert.equal(good.status, 200);
  } finally {
    await t.close();
  }
});

test('B12: write without CSRF token returns 403, with CSRF succeeds', async () => {
  const t = await makeServer();
  try {
    const noCsrf = await fetch(`${t.base}/api/goals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t.cookies },
      body: JSON.stringify({ title: 'x', body: 'y', repo_id: 1 }),
    });
    assert.equal(noCsrf.status, 403);
    await noCsrf.text();
    const withCsrf = await authed(t, '/api/goals', 'POST', { title: 'x', body: 'y', repo_id: 1 });
    assert.equal(withCsrf.status, 201);
  } finally {
    await t.close();
  }
});

test('B12: invalid status and date filters return 400', async () => {
  const t = await makeServer();
  try {
    const badStatus = await get(t, '/api/goals?status=bogus');
    assert.equal(badStatus.status, 400);
    const badFrom = await get(t, '/api/events?from=not-a-date');
    assert.equal(badFrom.status, 400);
    const badTo = await get(t, '/api/accounts/1/usage?to=garbage');
    assert.equal(badTo.status, 400);
    const okStatus = await get(t, '/api/goals?status=queued');
    assert.equal(okStatus.status, 200);
    const okFrom = await get(t, '/api/events?from=2026-01-01');
    assert.equal(okFrom.status, 200);
  } finally {
    await t.close();
  }
});
