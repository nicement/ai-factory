import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyMigration } from '../app/shared/db.ts';
import { createWebServer } from '../app/web/server.ts';
import { hashToken } from '../app/web/auth.ts';
import { storeRunMessage } from '../app/daemon/run_messages.ts';
import type { Server } from 'node:http';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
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
  close: () => Promise<void>;
}

function seedBase(db: DatabaseSync): void {
  db.prepare(`INSERT INTO operators (id, display_name, login, token_hash) VALUES (1, 'owner', 'owner', ?)`).run(
    hashToken('test-token'),
  );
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
  applyMigration(db, 1, MIGRATION);
  seedBase(db);
  const server = createWebServer(db);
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
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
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
    const cookies = res.headers.getSetCookie().join('; ');
    assert.match(cookies, /factory_csrf=/);
  } finally {
    await t.close();
  }
});

test('개요는 공장·계정·주의 개수를 돌려준다', async () => {
  const t = await makeServer();
  try {
    const res = await fetch(`${t.base}/api/overview`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      attention: { total: number };
      factories: Array<{ id: string }>;
      accounts: Array<{ display_name: string }>;
      goals_by_status: Record<string, number>;
    };
    assert.equal(data.attention.total, 0);
    assert.equal(data.factories.length, 1);
    assert.equal(data.factories[0]?.id, 'f1');
    assert.equal(data.accounts[0]?.display_name, 'owner');
    assert.deepEqual(data.goals_by_status, {});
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
    const listed = await fetch(`${t.base}/api/goals?status=queued`);
    const listedData = (await listed.json()) as { goals: Array<{ id: number }> };
    assert.equal(listedData.goals.length, 1);
    const filtered = await fetch(`${t.base}/api/goals?status=queued&factory=f2`);
    const filteredData = (await filtered.json()) as { goals: Array<unknown> };
    assert.equal(filteredData.goals.length, 0);
  } finally {
    await t.close();
  }
});

test('목표 등록에 제목이 없으면 400, 없는 레포면 400', async () => {
  const t = await makeServer();
  try {
    const missing = await authed(t, '/api/goals', 'POST', { body: 'x', repo_id: 1 });
    assert.equal(missing.status, 400);
    const badRepo = await authed(t, '/api/goals', 'POST', { title: 'x', body: 'y', repo_id: 99 });
    assert.equal(badRepo.status, 400);
  } finally {
    await t.close();
  }
});

test('개입함은 계획 승인·질문·막힘·knowledge를 합치고 주의 개수를 센다', async () => {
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
    const attention = await fetch(`${t.base}/api/attention`);
    const attentionData = (await attention.json()) as {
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
    assert.equal(attentionData.total, 4);
    assert.ok(attentionData.oldest_open_at);
    const inbox = await fetch(`${t.base}/api/inbox`);
    const inboxData = (await inbox.json()) as {
      items: Array<{ kind: string; source: string }>;
      total: number;
    };
    assert.equal(inboxData.total, 4);
    const kinds = inboxData.items.map((i) => i.kind).sort();
    assert.deepEqual(kinds, ['block', 'knowledge', 'plan_approval', 'question']);
    const filtered = await fetch(`${t.base}/api/inbox?kind=question`);
    const filteredData = (await filtered.json()) as { items: Array<{ kind: string }> };
    assert.equal(filteredData.items.length, 1);
    assert.equal(filteredData.items[0]?.kind, 'question');
  } finally {
    await t.close();
  }
});

test('계획을 승인하면 goal이 running이 되고 task와 decision이 생긴다', async () => {
  const t = await makeServer();
  try {
    const { planId } = seedPlanReviewGoal(t.db);
    const planBefore = await fetch(`${t.base}/api/plans/${planId}`);
    const planData = (await planBefore.json()) as {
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
    const res = await fetch(`${t.base}/api/runs/${runId}`);
    assert.equal(res.status, 200);
    const runData = (await res.json()) as { run: { role: string; stored_messages: number } };
    assert.equal(runData.run.role, 'implement');
    assert.equal(runData.run.stored_messages, 2);
    const messages = await fetch(`${t.base}/api/runs/${runId}/messages`);
    const messagesData = (await messages.json()) as {
      messages: Array<{ seq: number; body: string }>;
    };
    assert.equal(messagesData.messages.length, 2);
    assert.equal(messagesData.messages[0]?.seq, 0);
    assert.doesNotMatch(messagesData.messages[0]?.body ?? '', /sk-ant-abcdefghij/);
    const paged = await fetch(`${t.base}/api/runs/${runId}/messages?after=0`);
    const pagedData = (await paged.json()) as { messages: Array<{ seq: number }> };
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
    const res = await fetch(`${t.base}/api/accounts/1/usage`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { usage: Array<{ runs: number; cost_usd: number }> };
    assert.equal(data.usage.length, 1);
    assert.equal(data.usage[0]?.runs, 1);
    assert.equal(data.usage[0]?.cost_usd, 0.05);
    const byFactory = await fetch(`${t.base}/api/accounts/1/usage?group=factory`);
    const byFactoryData = (await byFactory.json()) as { usage: Array<{ factory_id: string }> };
    assert.equal(byFactoryData.usage[0]?.factory_id, 'f1');
    const missing = await fetch(`${t.base}/api/accounts/99/usage`);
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
      const res = await fetch(`${t.base}/api/stream?after=0`, { signal: controller.signal });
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
