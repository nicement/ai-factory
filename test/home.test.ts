import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import type { AddressInfo } from 'node:net';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { deriveGoalTitle } from '../app/web/goals.ts';
import { listRepoIssues } from '../app/web/catalog.ts';
import { createWebServer } from '../app/web/server.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const read = (name: string): string => fs.readFileSync(new URL(`../app/web/public/${name}`, import.meta.url), 'utf-8');
const INDEX_HTML = read('index.html');

type Screen = (...args: unknown[]) => string;
type Screens = { inboxCardHtml: Screen; overviewHtml: Screen; goalStepsHtml: Screen; composerHtml: Screen };

function loadScreens(): Screens {
  const element = { addEventListener() {}, classList: { toggle() {} }, querySelectorAll: () => [], dataset: {} };
  const context = vm.createContext({
    document: { getElementById: () => element, addEventListener() {}, querySelectorAll: () => [], cookie: '' },
    window: { addEventListener() {} },
    navigator: {},
    location: { hash: '' },
    console,
    setTimeout,
  });
  const source = (read('util.js') + read('app.js')).replace(/\ninit\(\);\s*$/, '\n');
  vm.runInContext(`${source}\nglobalThis.screens = { inboxCardHtml, overviewHtml, goalStepsHtml, composerHtml };`, context);
  return (context as unknown as { screens: Screens }).screens;
}

const ITEM = { source: 'request', id: 3, goal_id: 9, title: '<b>제목</b>', prompt: '물어봅니다', created_at: '2026-01-01 00:00:00', plan_id: null };

test('목표 제목은 본문의 첫 문장에서 만든다', () => {
  assert.equal(deriveGoalTitle('\n## 로그인 고치기\n설명'), '로그인 고치기');
  assert.equal(deriveGoalTitle('버튼을 고쳐줘. 모바일만.'), '버튼을 고쳐줘');
  assert.equal(deriveGoalTitle('v0.1.5 태그를 확인한다'), 'v0.1.5 태그를 확인한다');
  assert.equal([...deriveGoalTitle('가'.repeat(200))].length, 60);
  assert.equal(deriveGoalTitle('- '), '');
});

test('할 일 카드는 그 자리에서 처리할 버튼을 보여주고 내용을 이스케이프한다', () => {
  const { inboxCardHtml } = loadScreens();
  const question = inboxCardHtml({ ...ITEM, kind: 'question' }, false);
  assert.match(question, /data-answer="3">지시하고 재개/);
  assert.match(question, /&lt;b&gt;제목/);
  assert.doesNotMatch(question, /type="checkbox"/);
  assert.match(inboxCardHtml({ ...ITEM, kind: 'question' }, true), /type="checkbox"/);
  const plan = inboxCardHtml({ ...ITEM, kind: 'plan_approval', plan_id: 4 }, false);
  assert.match(plan, /data-approve-plan="4">승인/);
  assert.match(plan, /data-reject-plan="4"/);
  const merge = inboxCardHtml({ ...ITEM, kind: 'merge_ready', prompt: 'PR: https://github.com/a/b/pull/1" onclick="x' }, false);
  assert.match(merge, /href="https:\/\/github\.com\/a\/b\/pull\/1" target/);
  assert.doesNotMatch(inboxCardHtml({ ...ITEM, kind: 'merge_ready', prompt: 'PR: javascript:alert(1)' }, false), /PR 열기/);
});

test('첫 화면은 할 일, 맡기기, 진행 중 순서다', () => {
  const { overviewHtml, goalStepsHtml, composerHtml } = loadScreens();
  const goal = { id: 1, title: 't', status: 'running', tasks_done: 1, tasks_total: 2, cost_usd: 0 };
  const overview = { active_runs: [], fleet: [goal, { ...goal, id: 2, status: 'done' }], account: { max_concurrency: 4 }, accounts: [] };
  const repos = [{ id: 1, name: 'old/repo', last_goal_at: '2026-01-01' }, { id: 2, name: 'recent/repo', last_goal_at: '2026-02-01' }];
  const items = Array.from({ length: 5 }, (_, id) => ({ ...ITEM, id, kind: 'question' }));
  const html = overviewHtml(overview, { items }, repos);
  const order = ['지금 할 일 (5)', '새로 맡기기', '진행 중 (1)', '최근 끝난 일'].map((text) => html.indexOf(text));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every((index) => index >= 0));
  assert.match(html, /2개 더 보기/);
  assert.doesNotMatch(overviewHtml(overview, { items: [] }, repos), /지금 할 일/);
  const composer = composerHtml(repos);
  assert.ok(composer.indexOf('recent/repo') < composer.indexOf('old/repo'));
  assert.match(goalStepsHtml({ status: 'reviewing' }), /class="past".*class="past".*class="past".*status-bg-reviewing.*class="next"/);
});

test('폰 화면: 하단 메뉴, 한 열 칸반, 홈 화면 추가 정보가 있다', () => {
  const mobile = INDEX_HTML.slice(INDEX_HTML.indexOf('@media (max-width: 720px)'));
  assert.match(mobile, /\.kanban-col \{ flex: 0 0 100%/);
  assert.match(mobile, /input, select, textarea \{ font-size: 16px/);
  assert.match(mobile, /env\(safe-area-inset-bottom\)/);
  for (const page of ['', 'inbox', 'new', 'goals', 'more']) assert.ok(INDEX_HTML.includes(`<a href="#/${page}" data-nav="${page}"`), page);
  assert.ok(INDEX_HTML.includes('rel="manifest"'));
  assert.ok(INDEX_HTML.includes('rel="apple-touch-icon"'));
});

test('이슈 목록: 작성자를 구분하고 실패하면 자세한 오류를 숨긴다', async () => {
  const db = openDatabase(':memory:');
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'a/b', 'main'), (2, 'local', 'main')`).run();
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === 'api') return 'me\n';
    return JSON.stringify([
      { number: 1, title: 'mine', body: null, url: 'u1', author: { login: 'me' } },
      { number: 2, title: 'other', body: 'x'.repeat(30000), url: 'u2', author: { login: 'stranger' } },
      { number: 3, title: 'ghost', body: '', url: 'u3', author: null },
    ]);
  };
  const result = await listRepoIssues(db, 1, gh);
  const issues = (result.body as { issues: Array<{ own: boolean; body: string }> }).issues;
  assert.deepEqual(issues.map((issue) => issue.own), [true, false, false]);
  assert.equal(issues[1]?.body.length, 20000);
  assert.ok(calls[0]?.includes('a/b'));
  assert.equal((await listRepoIssues(db, 2, gh)).status, 400);
  assert.equal((await listRepoIssues(db, 9, gh)).status, 404);
  const failed = await listRepoIssues(db, 1, async () => {
    throw new Error('token ghp_secret');
  });
  assert.equal(failed.status, 502);
  assert.doesNotMatch(JSON.stringify(failed.body), /ghp_secret/);
  db.close();
});

test('정적 파일은 정해진 것만 열리고 이슈 조회는 로그인이 필요하다', async () => {
  const db = openDatabase(':memory:');
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  const server = createWebServer(db);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const manifest = await fetch(`${base}/manifest.webmanifest`);
    assert.match(manifest.headers.get('content-type') ?? '', /manifest\+json/);
    assert.equal(((await manifest.json()) as { display: string }).display, 'standalone');
    assert.equal((await fetch(`${base}/icon-180.png`)).headers.get('content-type'), 'image/png');
    for (const file of ['/server.ts', '/index.html', '/constructor', '/..%2fserver.ts']) assert.equal((await fetch(base + file)).status, 404, file);
    assert.equal((await fetch(`${base}/api/repos/1/issues`)).status, 401);
  } finally {
    server.close();
    db.close();
  }
});
