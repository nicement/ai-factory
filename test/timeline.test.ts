import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, ownerActedSince, runLoop, startDaemon } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { getGoalTimeline, timelineSteps } from '../app/web/timeline.ts';
import { createGoalComment } from '../app/web/goals.ts';

function setup(file = ':memory:'): DatabaseSync {
  const db = openDatabase(file);
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'a', 'a');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'a/b', 'main', 'f1');
    INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status) VALUES
      (1, 'f1', 1, '계획할 목표', '본문', 1, 'planning'), (2, 'f1', 1, '끝난 목표', '본문', 1, 'done')`);
  return db;
}

const assistant = (content: unknown[]) => ({ type: 'assistant', body: JSON.stringify({ type: 'assistant', message: { content } }) });

interface Timeline {
  rev: string;
  unchanged?: boolean;
  items: Array<{ type: string; active?: boolean; steps?: unknown[]; answered?: boolean }>;
}

test('에이전트 기록을 읽기 쉬운 단계로 바꾼다', () => {
  const steps = timelineSteps([
    { type: 'system', body: '{"type":"system"}' },
    assistant([{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '코드를 봅니다' }]),
    assistant([
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/Users/me/repo/src/web/a.ts' } },
      { type: 'tool_use', id: 't2', name: 'mcp__factory__submit_plan', input: { summary: '계획 요약' } },
      { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test\nmore' } },
    ]),
    { type: 'user', body: JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true }] } }) },
    { type: 'assistant', body: '깨진 기록' },
  ]);
  assert.deepEqual(steps, [
    { kind: 'text', text: '코드를 봅니다' },
    { kind: 'tool', text: '파일 읽기', detail: 'src/web/a.ts' },
    { kind: 'tool', text: '계획 제출', detail: '계획 요약' },
    { kind: 'tool', text: '명령 실행', detail: 'npm test', failed: true },
  ]);
});

test('대화는 댓글과 실행을 한 줄로 잇고 바뀐 것이 없으면 짧게 답한다', () => {
  const db = setup();
  db.exec(`INSERT INTO goal_messages (goal_id, author, body, created_at) VALUES (1, 'master', '계획을 냈습니다', '2026-01-01 00:00:01');
    INSERT INTO runs (id, goal_id, role, factory_id, trigger, started_at) VALUES (1, 1, 'planner', 'f1', 'start', '2026-01-01 00:00:00')`);
  createGoalComment(db, 1, { body: '이것도 봐줘' }, 1);
  const first = getGoalTimeline(db, 1).body as Timeline;
  assert.deepEqual(first.items.map((item) => item.type), ['message', 'comment', 'run']);
  assert.equal(first.items[2]?.active, true);
  assert.equal((getGoalTimeline(db, 1, first.rev).body as Timeline).unchanged, true);
  db.prepare(`INSERT INTO run_messages (run_id, seq, type, bytes_raw, body) VALUES (1, 0, 'assistant', 1, ?)`).run(assistant([{ type: 'text', text: '시작' }]).body);
  const next = getGoalTimeline(db, 1, first.rev).body as Timeline;
  assert.equal(next.items[2]?.steps?.length, 1);
  assert.equal(getGoalTimeline(db, 99).status, 404);
});

test('다른 목표가 실행 중일 때 남긴 댓글도 기다리지 않고 답한다', { timeout: 30000 }, async () => {
  const db = setup();
  let release = (): void => {};
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  let answeredWhilePlanning = false;
  let planning = false;
  const deps = {
    sdk: {
      query(request: { prompt: string }) {
        const isComment = request.prompt.includes('The owner left a comment');
        return {
          async accountInfo() {
            return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
          },
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: isComment ? 'comment' : 'plan' };
            if (isComment) {
              answeredWhilePlanning = planning;
              release();
            } else if (!planning) {
              planning = true;
              createGoalComment(db, 2, { body: '어떻게 됐어?' }, 1);
              await answered;
              db.exec(`UPDATE goals SET status = 'cancelled' WHERE id = 1`);
            }
            yield { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: isComment ? 'comment' : 'plan', result: '끝났습니다' };
          },
        };
      },
    },
    expectedAccount: { claudeAccountId: 1, email: 'owner@example.com', orgName: 'Owner Org' },
    repoRoot: '/tmp',
    worktreesRoot: '/tmp',
  } as unknown as LoopDeps;
  await runLoop(db, deps);
  assert.equal(answeredWhilePlanning, true);
  const reply = db.prepare(`SELECT body FROM goal_comments WHERE goal_id = 2 AND author = 'master'`).get() as { body: string };
  assert.equal(reply.body, '끝났습니다');
});

test('데몬은 사람이 무언가 하면 다음 확인 시각을 기다리지 않는다', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-wake-test-'));
  const dbPath = path.join(dir, 'factory.db');
  const db = setup(dbPath);
  db.exec(`UPDATE goals SET status = 'done'`);
  db.exec(`INSERT INTO events (actor_type, kind, message) VALUES ('daemon', 'x', 'x')`);
  assert.equal(ownerActedSince(db, 0), false);
  const deps = { sdk: {}, expectedAccount: { claudeAccountId: 1 }, repoRoot: dir, worktreesRoot: dir } as unknown as LoopDeps;
  const daemon = startDaemon({ dbPath }, deps, { pollMs: 600000, maxLoops: 2 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  db.exec(`INSERT INTO events (actor_type, operator_id, kind, message) VALUES ('human', 1, 'goal_create', 'x')`);
  await daemon;
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('대화 화면은 내용을 이스케이프하고 빠른 찾기는 목표를 먼저 보여준다', () => {
  const element = { addEventListener() {}, classList: { toggle() {} }, querySelectorAll: () => [], dataset: {} };
  const context = vm.createContext({
    document: { getElementById: () => element, addEventListener() {}, querySelectorAll: () => [], cookie: '' },
    window: { addEventListener() {} },
    navigator: {},
    location: { hash: '' },
    setTimeout,
  });
  const read = (name: string): string => fs.readFileSync(new URL(`../app/web/public/${name}`, import.meta.url), 'utf-8');
  const source = (read('util.js') + read('app.js')).replace(/\ninit\(\);\s*$/, '\n');
  vm.runInContext(`${source}\nglobalThis.screens = { timelineHtml, paletteMatches };`, context);
  const { timelineHtml, paletteMatches } = (context as unknown as {
    screens: { timelineHtml: (items: unknown[]) => string; paletteMatches: (query: string, goals: unknown[]) => Array<{ href: string }> };
  }).screens;
  const html = timelineHtml([
    { type: 'comment', id: 1, author: 'human', body: '<img src=x>', answered: false, at: '2026-01-01 00:00:00' },
    { type: 'run', id: 3, role: 'implement', active: true, liveness: 'live', started_at: '2026-01-01 00:00:00', steps: [{ kind: 'text', text: '<script>' }, { kind: 'tool', text: '파일 읽기', detail: '"><b>' }] },
  ]);
  assert.doesNotMatch(html, /<img|<script>|"><b>/);
  assert.match(html, /답변 대기 중/);
  assert.match(html, /#\/runs\/3/);
  const goals = [{ id: 4, title: '로그인 고치기', status: 'running', repo_name: 'a/b' }];
  assert.equal(paletteMatches('로그인', goals)[0]?.href, '#/goals/4');
  assert.equal(paletteMatches('설정', goals)[0]?.href, '#/settings');
});
