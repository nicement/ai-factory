import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyMigration } from '../app/shared/db.ts';
import { createWebServer } from '../app/web/server.ts';
import { setOperatorToken, clearLoginAttempts } from '../app/web/auth.ts';
import type { Server } from 'node:http';

const INDEX_HTML = fs.readFileSync(
  new URL('../app/web/public/index.html', import.meta.url),
  'utf-8',
);
const APP_JS = fs.readFileSync(new URL('../app/web/public/util.js', import.meta.url), 'utf-8') +
  fs.readFileSync(new URL('../app/web/public/app.js', import.meta.url), 'utf-8');
const README = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf-8');
const INSTALL_SH = fs.readFileSync(new URL('../scripts/install.sh', import.meta.url), 'utf-8');

function stripRootBlocks(css: string): string {
  return css
    .replace(/:root\s*{[^}]*}/g, '')
    .replace(/@media \(prefers-color-scheme: light\)\s*{\s*:root\s*{[^}]*}\s*}/g, '');
}

test('C4: CSS 변수가 있고 하드코딩된 색상 리터럴이 남지 않는다', () => {
  const style = INDEX_HTML.slice(INDEX_HTML.indexOf('<style>'), INDEX_HTML.indexOf('</style>'));
  for (const token of ['--bg', '--surface', '--border', '--text', '--muted', '--accent', '--danger', '--success', '--warn-bg', '--danger-bg', '--radius']) {
    assert.ok(style.includes(token + ':'), `missing token ${token}`);
  }
  assert.ok(style.includes('--accent: #00d992'), 'accent must be electric green per DESIGN.md');
  const rest = stripRootBlocks(style);
  for (const hex of ['#222', '#ddd', '#eee', '#f0f0ee', '#f6f6f4', '#777', '#c0392b', '#2e7d32']) {
    assert.ok(!rest.includes(hex), `hard-coded ${hex} remains outside :root`);
  }
});

test('C5: 다크가 기본이고 라이트가 prefers-color-scheme로 정의된다', () => {
  assert.ok(INDEX_HTML.includes('--bg: #101010'));
  assert.ok(INDEX_HTML.includes('@media (prefers-color-scheme: light)'));
  const design = fs.readFileSync(new URL('../DESIGN.md', import.meta.url), 'utf-8');
  assert.ok(design.includes('#00d992'));
});

test('C8: 로딩 플레이스홀더와 다시 시도 버튼이 있다', () => {
  assert.ok(INDEX_HTML.includes('<main id="app"><p>불러오는 중…</p></main>'));
  assert.ok(APP_JS.includes('id="err-retry"'));
  assert.ok(APP_JS.includes('data-retry-runs'));
  assert.ok(APP_JS.includes('data-retry-events'));
  assert.ok(APP_JS.includes('data-retry-atts'));
  assert.ok(APP_JS.includes('inputHasFocus()'));
});

test('C10: 포커스 표시, aria-live, aria-label이 있다', () => {
  assert.ok(INDEX_HTML.includes(':focus-visible'));
  assert.ok(INDEX_HTML.includes('aria-live="polite"'));
  assert.ok(APP_JS.includes('aria-live="polite"'));
  const inputs = APP_JS.match(/<input[^>]*>/g) ?? [];
  assert.ok(inputs.length > 0);
  for (const input of inputs) {
    assert.ok(input.includes('aria-label'), `input without aria-label: ${input}`);
  }
  assert.ok(APP_JS.includes('30분 지나면 주황, 2시간 지나면 빨강'));
});

test('모델 프로파일 UI: 설정 화면에 프리셋 선택과 역할별 select가 있다', () => {
  assert.ok(APP_JS.includes('모델 프로파일'));
  assert.ok(APP_JS.includes('현재 프로파일'));
  assert.ok(APP_JS.includes("['balanced', 'quality', 'savings', 'custom']"));
  assert.ok(APP_JS.includes('data-profile='));
  assert.ok(APP_JS.includes('추천. 품질과 비용의 균형'));
  assert.ok(APP_JS.includes('가장 정확하고 가장 비쌈'));
  assert.ok(APP_JS.includes('구현을 Haiku로, 가장 많이 절약'));
  assert.ok(APP_JS.includes('data-model-role='));
  for (const role of ['planner', 'implement', 'fix', 'review', 'verify']) {
    assert.ok(APP_JS.includes("role: '" + role + "'"), `missing role ${role}`);
  }
  assert.ok(APP_JS.includes("['opus', 'sonnet', 'haiku']"));
  assert.ok(APP_JS.includes('<option value="'));
  assert.ok(APP_JS.includes('model_presets'));
  assert.ok(APP_JS.includes('!modelKeys.has(k)'));
  assert.ok(APP_JS.includes('id="model-msg"'));
});

test('C1: 운영자 토큰 안내가 README·install.sh·로그인 폼에 있다', () => {
  assert.ok(README.includes('FACTORY_OPERATOR_TOKEN'));
  assert.ok(README.includes('data/operator-token'));
  assert.ok(INSTALL_SH.includes('FACTORY_OPERATOR_TOKEN'));
  assert.ok(INSTALL_SH.includes('openssl rand -hex 32'));
  assert.ok(INSTALL_SH.includes('data/operator-token'));
  assert.ok(APP_JS.includes('openssl rand -hex 32'));
  assert.ok(README.includes('## Getting started'));
  assert.ok(README.includes('operator token it prints'));
});

test('온보딩이 대시보드·데몬 실행까지 포함한다', () => {
  assert.ok(INSTALL_SH.includes('--no-start'));
  assert.ok(INSTALL_SH.includes('start_service web app/web/server.ts'));
  assert.ok(INSTALL_SH.includes('start_service daemon app/daemon/main.ts'));
  assert.ok(INSTALL_SH.includes('seed-owner.ts'));
  assert.ok(README.includes('--no-start'));
});

test('업데이트 스크립트가 풀·백업·검증·재시작을 포함한다', () => {
  const updateSh = fs.readFileSync(new URL('../scripts/update.sh', import.meta.url), 'utf-8');
  const refreshSh = fs.readFileSync(new URL('../scripts/refresh.sh', import.meta.url), 'utf-8');
  assert.ok(updateSh.includes('refresh.sh'));
  assert.ok(refreshSh.includes('git pull --ff-only'));
  assert.ok(refreshSh.includes('backups/factory-'));
  assert.ok(refreshSh.includes('git reset --hard'));
  assert.ok(refreshSh.includes('blue-green'));
  assert.ok(refreshSh.includes('-sTCP:LISTEN'));
  assert.ok(refreshSh.includes('OLD_WEB_PIDS'));
  assert.ok(README.includes('scripts/update.sh'));
  assert.ok(README.includes('scripts/refresh.sh'));
  const stopSh = fs.readFileSync(new URL('../scripts/stop.sh', import.meta.url), 'utf-8');
  const startSh = fs.readFileSync(new URL('../scripts/start.sh', import.meta.url), 'utf-8');
  assert.ok(stopSh.includes('data/$name.pid'));
  assert.ok(startSh.includes('data/operator-token'));
  assert.ok(README.includes('scripts/stop.sh'));
});

test('C2: 예시 목표가 템플릿 화면과 목표 폼에 있다', () => {
  assert.ok(APP_JS.includes('예시 목표'));
  assert.ok(APP_JS.includes('README 한 줄 수정'));
  assert.ok(APP_JS.includes('g-example'));
  assert.ok(APP_JS.includes('t-example'));
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['seed:demo'], 'node scripts/seed-demo.ts');
});

test('C2: seed:demo가 데모 데이터를 만든다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-seed-demo-'));
  try {
    const dbPath = path.join(dir, 'demo.db');
    const out = execFileSync(process.execPath, ['scripts/seed-demo.ts', dbPath], {
      cwd: path.join(import.meta.dirname, '..'),
      encoding: 'utf-8',
    });
    assert.match(out, /demo data seeded/);
    const db = openDatabase(dbPath);
    try {
      const goals = db.prepare(`SELECT COUNT(*) AS n FROM goals`).get() as { n: number };
      assert.equal(goals.n, 7);
      const plans = db.prepare(`SELECT COUNT(*) AS n FROM plans WHERE status = 'proposed'`).get() as { n: number };
      assert.equal(plans.n, 1);
      const requests = db.prepare(`SELECT COUNT(*) AS n FROM human_requests WHERE status = 'open'`).get() as { n: number };
      assert.ok(requests.n >= 2);
      const messages = db.prepare(`SELECT COUNT(*) AS n FROM run_messages`).get() as { n: number };
      assert.equal(messages.n, 2);
    } finally {
      db.close();
    }
    const out2 = execFileSync(process.execPath, ['scripts/seed-demo.ts', dbPath], {
      cwd: path.join(import.meta.dirname, '..'),
      encoding: 'utf-8',
    });
    assert.match(out2, /already present/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C3: 계획 검토 화면에 결과 설명과 승인 확인이 있다', () => {
  assert.ok(APP_JS.includes('승인하면 작업이 만들어지고 목표가 바로 실행됩니다. 반려하면 계획 단계로 돌아갑니다.'));
  assert.ok(APP_JS.includes('정말 승인할까요? 다시 눌러 확인'));
  assert.ok(APP_JS.includes('반려 의견 (선택 사항)'));
});

test('C6/C7/C9: 칸반·인박스·포맷 헬퍼가 있다', () => {
  assert.ok(APP_JS.includes("STATUS_LABELS"));
  assert.ok(APP_JS.includes("function formatBytes"));
  assert.ok(APP_JS.includes("function shortTs"));
  assert.ok(APP_JS.includes("function messageText"));
  assert.ok(APP_JS.includes("질문에 답하면 데몬이 다시 시작합니다"));
  assert.ok(APP_JS.includes('목표가 없습니다. 목표를 등록하면 여기에 나타납니다.'));
  assert.ok(APP_JS.includes('처리할 요청이 없습니다.'));
  assert.ok(APP_JS.includes('class="btn"'));
});

test('C6: 칸반 열이 1280px에서 가로 스크롤 없이 들어간다', () => {
  const col = INDEX_HTML.match(/\.kanban-col \{[^}]*\}/);
  assert.ok(col, 'kanban-col rule exists');
  assert.ok(col[0].includes('min-width: 0'), 'columns shrink to fit the container');
  assert.ok(col[0].includes('flex: 1 1 0'), 'columns share the container width');
  assert.ok(!col[0].includes('min-width: 150px'), 'no fixed column width forces overflow');
});

test('C10: 계획 상태도 한글 라벨로 표시된다', () => {
  assert.ok(APP_JS.includes("proposed: '제안됨'"));
  assert.ok(APP_JS.includes("approved: '승인됨'"));
  assert.ok(APP_JS.includes("rejected: '반려됨'"));
  assert.ok(APP_JS.includes('statusLabel(p.plan.status)'));
  assert.ok(APP_JS.includes('statusLabel(p.plan.goal_status)'));
});

test('UX: 함대 바는 목표 상태를 쓰고 roleLabel은 전역에 한 번만 정의된다', () => {
  assert.ok(APP_JS.includes("status-bg-' + esc(g.status)"));
  assert.equal(APP_JS.split('const roleLabel').length - 1, 1);
  assert.ok(APP_JS.indexOf('const roleLabel') < APP_JS.indexOf('function overviewHtml'));
});

test('UX: 목표 목록 헤더에 #와 진행 열이 있고 빈 행 colspan이 맞는다', () => {
  assert.ok(APP_JS.includes('<th>#</th><th>제목</th><th>상태</th><th>진행</th>'));
  assert.ok(APP_JS.includes('colspan="9"'));
  assert.ok(APP_JS.includes('g.tasks_done'));
});

test('UX: 개입함은 긴 내용을 접고 필터 탭에 개수를 보여준다', () => {
  assert.ok(APP_JS.includes('전체 내용 보기'));
  assert.ok(APP_JS.includes('data.counts'));
  assert.ok(APP_JS.includes("' disabled'"));
  assert.ok(APP_JS.includes('promptHtml(item.prompt)'));
  assert.ok(INDEX_HTML.includes('.tabs button:disabled'));
});

test('UX: 개요는 기록 검색을 아래로 접고 공장·계정을 접는다', () => {
  assert.ok(APP_JS.indexOf('<h2>함대</h2>') < APP_JS.indexOf('기록 검색'));
  assert.ok(APP_JS.includes("공장 (' + esc(o.factories.length)"));
  assert.ok(APP_JS.includes("계정 (' + esc(o.accounts.length)"));
  assert.ok(APP_JS.includes('수행 중 에이전트 0'));
});

test('UX: 설정은 한글 라벨·단위·토글을 쓰고 raw 제목이 없다', () => {
  for (const label of ['기록 보관 용량', '막힘 묶음 간격', '공장 2 사용', '데몬 확인 간격', '동시 실행 상한']) {
    assert.ok(APP_JS.includes(label), `missing setting label ${label}`);
  }
  assert.ok(!APP_JS.includes('<h2>settings</h2>'));
  assert.ok(APP_JS.includes("toggle: true"));
  assert.ok(APP_JS.includes('<option value="1"'));
  assert.ok(APP_JS.includes('규칙이 없습니다'));
  assert.ok(APP_JS.includes('shortPath(r.local_path)'));
  assert.ok(APP_JS.includes("owner: '소유자'"));
});

test('UX: 목표 상세 접힌 섹션에 개수가 있고 요청 종류·상태가 한글이다', () => {
  assert.ok(APP_JS.includes("결정과 가정 (' + esc(d.decisions.length)"));
  assert.ok(APP_JS.includes("산출물 (' + esc(d.artifacts.length)"));
  assert.ok(APP_JS.includes("요청 (' + esc(d.requests.length)"));
  assert.ok(APP_JS.includes("plan_approval: '계획 승인'"));
  assert.ok(APP_JS.includes("open: '열림'"));
  assert.ok(APP_JS.includes("answered: '답변됨'"));
  assert.ok(APP_JS.includes('run · 이벤트'));
  assert.ok(!APP_JS.includes('id="ctl-msg" class="muted" aria-live="polite"></span></details>'));
});

const MIGRATION1 = fs.readFileSync(new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url), 'utf-8');
const MIGRATION2 = fs.readFileSync(new URL('../app/shared/schema/migrations/002_init.sql', import.meta.url), 'utf-8');
const MIGRATION3 = fs.readFileSync(new URL('../app/shared/schema/migrations/003_init.sql', import.meta.url), 'utf-8');
const MIGRATION4 = fs.readFileSync(new URL('../app/shared/schema/migrations/004_init.sql', import.meta.url), 'utf-8');

async function makeServer(): Promise<{ db: DatabaseSync; server: Server; base: string; cookies: string; csrf: string; close: () => Promise<void> }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-design-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyMigration(db, 1, MIGRATION1);
  applyMigration(db, 2, MIGRATION2);
  applyMigration(db, 3, MIGRATION3);
  applyMigration(db, 4, MIGRATION4);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  setOperatorToken(db, 1, 'test-token');
  db.prepare(`INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'factory 1', 1, 10)`).run();
  db.prepare(`INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'practice/repo', 'main', 'f1')`).run();
  db.prepare(`INSERT INTO goals (id, repo_id, title, body, status, created_by) VALUES (1, 1, 'README 한 줄', '본문', 'ready_to_merge', 1)`).run();
  const server = createWebServer(db, path.join(dir, 'transcripts'), {
    dbPath: path.join(dir, 'test.db'),
    attachmentsDir: path.join(dir, 'attachments'),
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
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('C6: 칸반 API가 6개 열을 한글 라벨로 돌려준다', async () => {
  const t = await makeServer();
  try {
    const res = await fetch(`${t.base}/api/kanban`, { headers: { Cookie: t.cookies } });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { columns: Array<{ key: string; label: string; goals: Array<{ id: number; status: string }> }> };
    assert.equal(data.columns.length, 6);
    assert.deepEqual(data.columns.map((c) => c.label), ['대기', '계획', '실행', '검토', '승인 대기', '종료']);
    const approval = data.columns.find((c) => c.key === 'approval');
    assert.deepEqual(approval?.goals.map((g) => g.id), [1]);
    assert.equal(approval?.goals[0]?.status, 'ready_to_merge');
  } finally {
    await t.close();
  }
});

test('C8: 메인 페이지에 로딩 플레이스홀더가 있다', async () => {
  const t = await makeServer();
  try {
    const res = await fetch(`${t.base}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    const text = await res.text();
    assert.ok(text.includes('<main id="app"><p>불러오는 중…</p></main>'));
    const jsRes = await fetch(`${t.base}/app.js`);
    assert.equal(jsRes.headers.get('cache-control'), 'no-cache');
    await jsRes.text();
    assert.ok(text.includes('aria-live="polite"'));
  } finally {
    await t.close();
  }
});
