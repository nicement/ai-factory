import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../shared/db.ts';
import { DEVICES, findChrome, launchBrowser, stopProcess } from './browser.ts';
import type { Browser } from './browser.ts';
import { defaultExecuteGit, defaultGitOutput, ensureWorktreeDeps, insertEvent, recordGoalMessage, scrubbedVerifyEnv } from './core.ts';
import type { GoalRow } from './core.ts';
import { redact } from './redact.ts';
import type { LoopDeps } from './sessions.ts';

export const PREVIEW_PATHS_MAX = 5;
export const PREVIEW_TIMEOUT_MS = 10 * 60 * 1000;
const SERVER_START_MS = 90000;
const LOG_TAIL_CHARS = 600;
const UI_FILE = /\.(html?|css|scss|sass|less|jsx?|tsx?|mjs|vue|svelte|astro|mdx|svg|png|jpe?g|webp|gif|ico|woff2?|ejs|erb|hbs|njk|liquid|twig|php)$/i;
const NOT_UI = /(^|\/)(test|tests|__tests__|spec|e2e)\/|\.(test|spec|config)\.[^/]+$/i;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export function touchesScreen(files: readonly string[]): boolean {
  return files.some((file) => UI_FILE.test(file) && !NOT_UI.test(file));
}

export function previewPaths(text: string): string[] {
  const paths = text
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter((line) => /^\/(?![/\\])[^\s]*$/.test(line));
  return [...new Set(paths)].slice(0, PREVIEW_PATHS_MAX);
}

export interface PreviewServer {
  origin: string;
  stop(): Promise<void>;
}

export async function serveStatic(root: string): Promise<PreviewServer> {
  const base = fs.realpathSync(root);
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
      if (pathname.split('/').some((part) => part.startsWith('.'))) throw new Error('hidden');
      let file = path.join(base, pathname);
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
      const real = fs.realpathSync(file);
      if (!real.startsWith(base + path.sep)) throw new Error('outside');
      const body = fs.readFileSync(real);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function serveCommand(command: string, cwd: string, signal: AbortSignal): Promise<PreviewServer> {
  const port = await freePort();
  const child = spawn('bash', ['-c', command.replaceAll('{port}', String(port))], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...scrubbedVerifyEnv(), PORT: String(port), HOST: '127.0.0.1', BROWSER: 'none', NO_COLOR: '1' },
  });
  let log = '';
  const keep = (chunk: Buffer): void => {
    log = (log + chunk.toString('utf-8')).slice(-LOG_TAIL_CHARS * 4);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('error', () => {});
  const deadline = Date.now() + SERVER_START_MS;
  while (Date.now() < deadline && child.exitCode === null && !signal.aborted) {
    for (const host of ['127.0.0.1', 'localhost']) {
      const origin = `http://${host}:${port}`;
      const reached = await fetch(origin, { redirect: 'manual', signal: AbortSignal.timeout(5000) }).then(() => true, () => false);
      if (reached) return { origin, stop: () => stopProcess(child) };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const reason = child.exitCode !== null ? '미리보기 명령이 바로 끝났습니다' : '미리보기 서버가 응답하지 않았습니다';
  await stopProcess(child);
  throw new Error([reason, log.trim().slice(-LOG_TAIL_CHARS)].filter(Boolean).join('\n'));
}

interface Shot {
  path: string;
  device: string;
  image: Buffer | null;
}

async function shoot(browser: Browser, dir: string, command: string, paths: readonly string[], signal: AbortSignal): Promise<Shot[]> {
  if (!command && !fs.existsSync(path.join(dir, 'index.html'))) return [];
  if (command) await ensureWorktreeDeps(dir, signal);
  const server = command ? await serveCommand(command, dir, signal) : await serveStatic(dir);
  try {
    const shots: Shot[] = [];
    for (const route of paths) {
      const url = new URL(route, server.origin);
      if (url.origin !== server.origin) continue;
      const found = await fetch(url, { signal: AbortSignal.timeout(30000) }).then((res) => res.status !== 404, () => false);
      for (const device of DEVICES) {
        if (signal.aborted) throw new Error('중단했습니다');
        shots.push({ path: route, device: device.name, image: found ? await browser.capture(url.href, device) : null });
      }
    }
    return shots;
  } finally {
    await server.stop();
  }
}

export async function capturePreview(db: DatabaseSync, deps: LoopDeps, goal: GoalRow, worktree: string, signal: AbortSignal): Promise<void> {
  const previewsDir = deps.previewsDir;
  if (!previewsDir) return;
  const repo = db
    .prepare(`SELECT default_branch, local_path, preview_enabled, preview_command, preview_paths FROM repos WHERE id = ?`)
    .get(goal.repo_id) as
    | { default_branch: string; local_path: string | null; preview_enabled: number; preview_command: string; preview_paths: string }
    | undefined;
  if (!repo || !repo.preview_enabled) return;
  const gitOutput = deps.gitOutput ?? defaultGitOutput;
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  const repoRoot = repo.local_path ?? deps.repoRoot;
  const command = repo.preview_command.trim();
  const paths = previewPaths(repo.preview_paths);
  const temporary: string[] = [];
  let browser: Browser | null = null;
  try {
    const head = gitOutput(['git', '-C', worktree, 'rev-parse', 'HEAD']).trim();
    if (db.prepare(`SELECT id FROM goal_previews WHERE goal_id = ? AND head = ? LIMIT 1`).get(goal.id, head)) return;
    const dir = path.join(previewsDir, String(goal.id));
    db.prepare(`DELETE FROM goal_previews WHERE goal_id = ?`).run(goal.id);
    fs.rmSync(dir, { recursive: true, force: true });
    const base = gitOutput(['git', '-C', worktree, 'merge-base', 'HEAD', `origin/${repo.default_branch}`]).trim();
    const files = gitOutput(['git', '-C', worktree, 'diff', '--name-only', '-z', base, 'HEAD']).split('\0').filter(Boolean);
    if (paths.length === 0 || !touchesScreen(files)) return;
    if (!command && !fs.existsSync(path.join(worktree, 'index.html'))) return;
    const chrome = findChrome();
    if (!chrome) throw new Error('Chrome을 찾지 못했습니다. 공장 컴퓨터에 Chrome을 설치하거나 FACTORY_CHROME_PATH를 정해주세요.');
    const checkout = (name: string, commit: string): string => {
      const target = path.join(deps.workRoot, 'previews', `g${goal.id}-${name}`);
      removeCheckout(executeGit, repoRoot, target);
      temporary.push(target);
      executeGit(['git', '-C', repoRoot, 'worktree', 'add', '--detach', target, commit]);
      return target;
    };
    const beforeDir = checkout('before', base);
    const afterDir = checkout('after', head);
    browser = await launchBrowser(chrome);
    const after = (await shoot(browser, afterDir, command, paths, signal)).filter((shot) => shot.image);
    if (after.length === 0) throw new Error('찍을 화면이 없습니다. 설정에서 미리보기 주소를 확인해주세요.');
    let beforeError = '';
    const before = await shoot(browser, beforeDir, command, paths, signal).catch((err: unknown) => {
      beforeError = err instanceof Error ? (err.message.split('\n')[0] as string) : '알 수 없는 오류';
      return [] as Shot[];
    });
    if (signal.aborted) return;
    const stamp = `${head.slice(0, 12)}-${Date.now().toString(36)}`;
    fs.mkdirSync(dir, { recursive: true });
    const rows = after.map((shot, index) => {
      const image = shot.image as Buffer;
      const previous = before.find((candidate) => candidate.path === shot.path && candidate.device === shot.device)?.image ?? null;
      const changed = previous === null || !previous.equals(image);
      const afterFile = `${stamp}-${index}-after.webp`;
      const beforeFile = previous && changed ? `${stamp}-${index}-before.webp` : null;
      fs.writeFileSync(path.join(dir, afterFile), image, { mode: 0o600 });
      if (beforeFile && previous) fs.writeFileSync(path.join(dir, beforeFile), previous, { mode: 0o600 });
      return { shot, beforeFile, afterFile, changed };
    });
    withTransaction(db, () => {
      for (const row of rows) {
        db.prepare(
          `INSERT INTO goal_previews (goal_id, head, path, device, before_file, after_file, changed) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(goal.id, head, row.shot.path, row.shot.device, row.beforeFile, row.afterFile, row.changed ? 1 : 0);
      }
    });
    const changed = new Set(rows.filter((row) => row.changed).map((row) => row.shot.path)).size;
    recordGoalMessage(db, {
      goalId: goal.id,
      author: 'system',
      kind: 'preview',
      body: [
        changed ? `결과 화면을 찍었습니다. 달라진 화면 ${changed}개를 위에서 볼 수 있습니다.` : '결과 화면을 찍었습니다. 찍은 화면에서는 달라진 곳이 없습니다.',
        ...(beforeError ? [`바꾸기 전 화면은 찍지 못했습니다: ${beforeError}`] : []),
      ].join('\n'),
    });
  } catch (err) {
    if (signal.aborted) return;
    const reason = redact(err instanceof Error ? err.message : '알 수 없는 오류', deps.knownSecrets ?? []).text;
    insertEvent(db, { actorType: 'daemon', factoryId: goal.factory_id, goalId: goal.id, kind: 'preview', message: `preview failed: ${reason}` });
    recordGoalMessage(db, { goalId: goal.id, author: 'system', kind: 'preview', body: `결과 화면을 찍지 못했습니다. merge에는 영향이 없습니다.\n${reason}` });
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const dir of temporary) removeCheckout(executeGit, repoRoot, dir);
  }
}

function removeCheckout(executeGit: (argv: string[]) => void, repoRoot: string, dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    executeGit(['git', '-C', repoRoot, 'worktree', 'remove', '--force', dir]);
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    try {
      executeGit(['git', '-C', repoRoot, 'worktree', 'prune']);
    } catch {
      return;
    }
  }
}
