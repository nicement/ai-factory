import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, getGoal } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { GoalRow } from '../app/daemon/core.ts';
import { findChrome } from '../app/daemon/browser.ts';
import { capturePreview, previewPaths, serveCommand, serveStatic, touchesScreen } from '../app/daemon/preview.ts';
import { patchRepo } from '../app/web/catalog.ts';
import { getGoalDetail } from '../app/web/goals.ts';
import { createWebServer } from '../app/web/server.ts';
import { setOperatorToken } from '../app/web/auth.ts';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', env: ENV, stdio: 'pipe' }).trim();

test('화면과 관계있는 변경과 찍을 주소를 가려낸다', () => {
  assert.equal(touchesScreen(['src/App.tsx', 'README.md']), true);
  assert.equal(touchesScreen(['public/logo.png']), true);
  assert.equal(touchesScreen(['README.md', 'server/db.py', 'test/home.test.ts', 'vite.config.ts']), false);
  assert.deepEqual(previewPaths('/\n/orders, /a?b=1\n//evil.test\nhttps://evil.test\n/\\evil\n/'), ['/', '/orders', '/a?b=1']);
  assert.equal(previewPaths('/1\n/2\n/3\n/4\n/5\n/6').length, 5);
});

test('정적 미리보기 서버는 숨긴 파일과 폴더 밖을 내주지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-static-'));
  fs.mkdirSync(path.join(dir, 'site'));
  fs.writeFileSync(path.join(dir, 'site', 'index.html'), 'home');
  fs.writeFileSync(path.join(dir, 'site', '.env'), 'secret');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'secret');
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(dir, 'site', 'link.txt'));
  const server = await serveStatic(path.join(dir, 'site'));
  try {
    assert.equal(await (await fetch(server.origin)).text(), 'home');
    for (const route of ['/.env', '/%2e%2e/outside.txt', '/link.txt', '/none']) assert.equal((await fetch(server.origin + route)).status, 404, route);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('실행 명령은 빈 포트로 띄우고 끝나면 내리며, 실패하면 이유를 알려준다', async () => {
  const signal = new AbortController().signal;
  const script = `require('http').createServer((q,r)=>r.end(String(process.env.FACTORY_OPERATOR_TOKEN))).listen(process.argv[1])`;
  process.env['FACTORY_OPERATOR_TOKEN'] = 'secret-token';
  try {
    const server = await serveCommand(`node -e "${script}" {port}`, os.tmpdir(), signal);
    assert.equal(await (await fetch(server.origin)).text(), 'undefined');
    await server.stop();
    await assert.rejects(fetch(server.origin));
  } finally {
    delete process.env['FACTORY_OPERATOR_TOKEN'];
  }
  await assert.rejects(serveCommand('echo 포트 없음; exit 3', os.tmpdir(), signal), /바로 끝났습니다[\s\S]*포트 없음/);
});

test('미리보기 설정은 주인이 정하고 잘못된 주소는 거절한다', () => {
  const db = openDatabase(':memory:');
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner'); INSERT INTO repos (id, name) VALUES (1, 'a/b')`);
  assert.equal(patchRepo(db, 1, { preview_command: 'npm run dev -- --port {port}', preview_paths: '/\n/orders', preview_enabled: false }, 1).status, 200);
  assert.deepEqual({ ...(db.prepare(`SELECT preview_command, preview_paths, preview_enabled FROM repos`).get() as object) }, { preview_command: 'npm run dev -- --port {port}', preview_paths: '/\n/orders', preview_enabled: 0 });
  assert.equal(patchRepo(db, 1, { preview_paths: 'https://evil.test' }, 1).status, 400);
  assert.equal(patchRepo(db, 1, { preview_command: 'a\nb' }, 1).status, 400);
});

test('바뀐 화면의 전후를 찍어 보여주고 작업 공간은 건드리지 않는다', { skip: findChrome() ? false : 'Chrome이 없다', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-preview-'));
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  const worktree = path.join(dir, 'wt');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  git(repo, 'checkout', '-q', '-B', 'main');
  const page = (color: string): string => `<!doctype html><meta name="viewport" content="width=device-width"><body style="background:${color}">화면`;
  fs.writeFileSync(path.join(repo, 'index.html'), page('white'));
  fs.writeFileSync(path.join(repo, 'same.html'), page('gray'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'work');
  fs.writeFileSync(path.join(worktree, 'index.html'), page('tomato'));
  fs.writeFileSync(path.join(worktree, 'new.html'), page('gold'));
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-q', '-m', 'work');
  const dbPath = path.join(dir, 'factory.db');
  const db = openDatabase(dbPath);
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`);
  db.prepare(`INSERT INTO repos (id, name, local_path, preview_paths) VALUES (1, 'a/b', ?, ?)`).run(repo, '/\n/same.html\n/new.html\n/missing.html');
  db.exec(`INSERT INTO goals (id, repo_id, title, body, created_by, status) VALUES (1, 1, 't', 'b', 1, 'reviewing')`);
  const deps = {
    repoRoot: repo,
    workRoot: dir,
    previewsDir: path.join(dir, 'previews'),
    executeGit: (argv: string[]) => {
      execFileSync(argv[0] as string, argv.slice(1), { env: ENV, stdio: 'pipe' });
    },
  } as unknown as LoopDeps;
  const token = 'preview-test-token-preview-test-token';
  setOperatorToken(db, 1, token);
  const web = createWebServer(db, undefined, { dbPath });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', () => resolve()));
  try {
    const goal = getGoal(db, 1) as GoalRow;
    const signal = new AbortController().signal;
    await capturePreview(db, deps, goal, worktree, signal);
    const { previews } = getGoalDetail(db, 1).body as { previews: Array<{ id: number; path: string; device: string; has_before: number; changed: number }> };
    assert.deepEqual(
      previews.map((item) => [item.path, item.device, item.has_before, item.changed]),
      [
        ['/', 'phone', 1, 1],
        ['/', 'desktop', 1, 1],
        ['/same.html', 'phone', 0, 0],
        ['/same.html', 'desktop', 0, 0],
        ['/new.html', 'phone', 0, 1],
        ['/new.html', 'desktop', 0, 1],
      ],
    );
    assert.equal(git(worktree, 'status', '--porcelain'), '');
    assert.equal(git(repo, 'worktree', 'list').split('\n').length, 2);
    const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}/api/goals/1/previews/${previews[0]?.id}`;
    const cookie = { headers: { Cookie: `factory_operator=${token}` } };
    const image = await fetch(`${base}/after`, cookie);
    assert.equal(image.headers.get('content-type'), 'image/webp');
    assert.equal(Buffer.from(await image.arrayBuffer()).subarray(8, 12).toString(), 'WEBP');
    assert.equal((await fetch(`${base}/after`)).status, 401);
    assert.equal((await fetch(`${base}/other`, cookie)).status, 404);
    const kept = fs.readdirSync(path.join(dir, 'previews', '1')).sort();
    await capturePreview(db, deps, goal, worktree, signal);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'previews', '1')).sort(), kept);
    db.exec(`UPDATE repos SET preview_command = 'exit 1'`);
    fs.writeFileSync(path.join(worktree, 'index.html'), page('blue'));
    git(worktree, 'commit', '-q', '-am', 'more');
    await capturePreview(db, deps, goal, worktree, signal);
    const last = db.prepare(`SELECT body FROM goal_messages ORDER BY id DESC LIMIT 1`).get() as { body: string };
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM goal_previews`).get() as { n: number }).n, 0);
    assert.match(last.body, /찍지 못했습니다. merge에는 영향이 없습니다/);
  } finally {
    web.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
