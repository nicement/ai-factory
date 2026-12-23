import http from 'node:http';
import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../daemon/main.ts';
import {
  checkWriteAuth,
  findOperatorByLogin,
  loginAllowed,
  newCsrfToken,
  operatorCookieHeader,
  operatorFromRequest,
  csrfCookieHeader,
  recordLoginFailure,
  resetLoginAttempts,
  setOperatorToken,
  parseCookies,
  validCsrfPair,
  verifyOperatorToken,
  OPERATOR_TOKEN_MIN_LENGTH,
  CSRF_COOKIE,
  OPERATOR_COOKIE,
} from './auth.ts';
import { handleStream } from './sse.ts';
import * as api from './api.ts';
import { resolveContainedPath } from '../daemon/archive.ts';
import { getGoalTimeline } from './timeline.ts';
import { createPushSubscription, deletePushSubscription, getPush, startPushNotifier, testPush } from './push.ts';

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
};

const STATIC_ASSETS: Record<string, { file: string; type: string }> = Object.assign(Object.create(null), {
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json' },
  '/sw.js': { file: 'sw.js', type: 'text/javascript; charset=utf-8' },
  '/icon-180.png': { file: 'icon-180.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
});

export const DEFAULT_WEB_PORT = 8787;
export const DEFAULT_WEB_HOST = '127.0.0.1';

export interface WebOptions {
  dbPath?: string;
  port?: number;
  host?: string;
}

export function resolveWebDbPath(
  options: WebOptions,
  env: Record<string, string | undefined> = process.env,
): string {
  return options.dbPath ?? env['FACTORY_DB_PATH'] ?? 'data/factory.db';
}

export function resolveWebPort(
  options: WebOptions,
  env: Record<string, string | undefined> = process.env,
): number {
  if (options.port !== undefined) return options.port;
  const raw = env['FACTORY_WEB_PORT'];
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return DEFAULT_WEB_PORT;
}

export function publicDir(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(dir, 'public');
}

export function ensureWebMigration(db: DatabaseSync): number {
  return applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
}

export function bootstrapOperatorToken(
  db: DatabaseSync,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const token = env['FACTORY_OPERATOR_TOKEN'];
  if (!token) return false;
  if (token.length < OPERATOR_TOKEN_MIN_LENGTH) {
    throw new Error(
      `FACTORY_OPERATOR_TOKEN must be at least ${OPERATOR_TOKEN_MIN_LENGTH} characters`,
    );
  }
  let operator = findOperatorByLogin(db, 'owner');
  if (!operator) {
    db.prepare(`INSERT INTO operators (display_name, login, role) VALUES ('owner', 'owner', 'owner')`).run();
    operator = findOperatorByLogin(db, 'owner');
    if (!operator) return false;
  }
  setOperatorToken(db, operator.id, token);
  return true;
}

export function parseQuery(raw: string): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!raw) return out;
  for (const part of raw.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) {
      out[decodeURIComponent(part)] = '';
      continue;
    }
    out[decodeURIComponent(part.slice(0, eq))] = decodeURIComponent(part.slice(eq + 1));
  }
  return out;
}

export const BODY_LIMIT_BYTES = 1024 * 1024;
export const ATTACHMENT_BODY_LIMIT_BYTES = 36 * 1024 * 1024;

export function readBody(req: IncomingMessage, limit = BODY_LIMIT_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

export function sendJson(res: ServerResponse, result: api.ApiResult): void {
  const body = JSON.stringify(result.body);
  res.writeHead(result.status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body, 'utf-8'),
    ...SECURITY_HEADERS,
  });
  res.end(body);
}

export function parseId(segment: string | undefined): number | null {
  if (segment === undefined) return null;
  const parsed = Number.parseInt(segment, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== segment) return null;
  return parsed;
}

export interface WebDirs {
  dbPath?: string;
  transcriptsDir?: string;
  attachmentsDir?: string;
  backupsDir?: string;
}

export function createWebServer(
  db: DatabaseSync,
  transcriptsDir?: string,
  dirs: WebDirs = {},
): http.Server {
  const indexHtml = fs.readFileSync(path.join(publicDir(), 'index.html'), 'utf-8');
  const appJs = fs.readFileSync(path.join(publicDir(), 'util.js'), 'utf-8') + fs.readFileSync(path.join(publicDir(), 'app.js'), 'utf-8');
  const webDirs: WebDirs = {
    transcriptsDir,
    attachmentsDir: dirs.attachmentsDir,
    backupsDir: dirs.backupsDir,
    dbPath: dirs.dbPath,
  };
  return http.createServer((req, res) => {
    void handleRequest(db, req, res, indexHtml, appJs, webDirs).catch((err: unknown) => {
      if (res.writableEnded) return;
      console.error(`web: request failed: ${err instanceof Error ? err.message : String(err)}`);
      sendJson(res, { status: 500, body: { error: 'internal error' } });
    });
  });
}

async function handleRequest(
  db: DatabaseSync,
  req: IncomingMessage,
  res: ServerResponse,
  indexHtml: string,
  appJs: string,
  dirs: WebDirs,
): Promise<void> {
  const rawUrl = req.url ?? '/';
  const qmark = rawUrl.indexOf('?');
  const pathname = qmark < 0 ? rawUrl : rawUrl.slice(0, qmark);
  const query = parseQuery(qmark < 0 ? '' : rawUrl.slice(qmark + 1));
  const method = req.method ?? 'GET';
  const segments = pathname.split('/').filter((s) => s.length > 0);
  if (method === 'POST' && pathname === '/share') {
    req.resume();
    res.writeHead(303, { Location: '/#/new?shared=missed', ...SECURITY_HEADERS });
    res.end();
    return;
  }
  if (method === 'GET' && (pathname === '/' || pathname === '/share')) {
    const cookies = parseCookies(req.headers['cookie']);
    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': String(Buffer.byteLength(indexHtml, 'utf-8')),
      ...SECURITY_HEADERS,
    };
    if (!cookies[CSRF_COOKIE]) {
      headers['Set-Cookie'] = csrfCookieHeader(newCsrfToken());
    }
    res.writeHead(200, headers);
    res.end(indexHtml);
    return;
  }
  if (method === 'GET' && pathname === '/app.js') {
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': String(Buffer.byteLength(appJs, 'utf-8')),
      ...SECURITY_HEADERS,
    });
    res.end(appJs);
    return;
  }
  const asset = method === 'GET' ? STATIC_ASSETS[pathname] : undefined;
  if (asset) {
    const content = fs.readFileSync(path.join(publicDir(), asset.file));
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Cache-Control': 'no-cache',
      'Content-Length': String(content.length),
      ...SECURITY_HEADERS,
    });
    res.end(content);
    return;
  }
  if (method === 'GET' && pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (segments[0] !== 'api') {
    sendJson(res, { status: 404, body: { error: 'not found' } });
    return;
  }
  if (method === 'GET' && segments[1] === 'stream') {
    const reader = operatorFromRequest(db, req.headers as Record<string, string | string[] | undefined>);
    if (!reader) {
      sendJson(res, { status: 401, body: { error: 'operator login required' } });
      return;
    }
    res.setHeader('X-Frame-Options', SECURITY_HEADERS['X-Frame-Options'] as string);
    res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'] as string);
    res.setHeader('X-Content-Type-Options', SECURITY_HEADERS['X-Content-Type-Options'] as string);
    const after = Number.parseInt(query['after'] ?? '0', 10);
    const stop = handleStream(db, res, Number.isFinite(after) ? after : 0);
    req.on('close', stop);
    return;
  }
  let parsedBody: unknown = null;
  if (method === 'GET' && segments[1] === 'auth' && segments[2] === 'status') {
    const operator = operatorFromRequest(db, req.headers as Record<string, string | string[] | undefined>);
    if (!operator) {
      sendJson(res, { status: 200, body: { logged_in: false } });
      return;
    }
    sendJson(res, { status: 200, body: { logged_in: true, login: operator.login, role: operator.role } });
    return;
  }
  if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
    const takesFiles =
      method === 'POST' && segments[1] === 'goals' && (segments.length === 2 || (segments.length === 4 && segments[3] === 'attachments'));
    const signedIn = takesFiles && checkWriteAuth(db, req.headers as Record<string, string | string[] | undefined>).ok;
    const text = await readBody(req, signedIn ? ATTACHMENT_BODY_LIMIT_BYTES : BODY_LIMIT_BYTES);
    if (text.trim()) {
      try {
        parsedBody = JSON.parse(text) as unknown;
      } catch {
        sendJson(res, { status: 400, body: { error: 'body must be JSON' } });
        return;
      }
    }
  }
  if (method === 'POST' && segments[1] === 'auth' && segments[2] === 'login') {
    const record = api.asRecord(parsedBody);
    const login = record ? api.reqString(record, 'login') : null;
    const token = record && typeof record['token'] === 'string' ? (record['token'] as string) : null;
    if (!login || !token) {
      sendJson(res, { status: 400, body: { error: 'login and token are required' } });
      return;
    }
    const ip = req.socket.remoteAddress ?? '';
    if (!loginAllowed(login, ip)) {
      sendJson(res, { status: 429, body: { error: 'too many login attempts' } });
      return;
    }
    if (!verifyOperatorToken(db, login, token)) {
      recordLoginFailure(login, ip);
      sendJson(res, { status: 401, body: { error: 'invalid login' } });
      return;
    }
    resetLoginAttempts(login, ip);
    const operator = findOperatorByLogin(db, login);
    const csrf = newCsrfToken();
    res.setHeader('Set-Cookie', [operatorCookieHeader(token), csrfCookieHeader(csrf)]);
    sendJson(res, {
      status: 200,
      body: { operator_id: operator?.id, login: operator?.login, role: operator?.role },
    });
    return;
  }
  if (method === 'POST' && segments[1] === 'auth' && segments[2] === 'logout') {
    if (!validCsrfPair(req.headers as Record<string, string | string[] | undefined>)) {
      sendJson(res, { status: 403, body: { error: 'csrf token required' } });
      return;
    }
    res.setHeader('Set-Cookie', [
      `${OPERATOR_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
      `${CSRF_COOKIE}=; SameSite=Strict; Path=/; Max-Age=0`,
    ]);
    sendJson(res, { status: 200, body: { ok: true } });
    return;
  }
  if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
    const auth = checkWriteAuth(db, req.headers as Record<string, string | string[] | undefined>);
    if (!auth.ok) {
      sendJson(res, { status: auth.status, body: { error: auth.message } });
      return;
    }
    sendJson(res, await routeWrite(db, method, segments, query, parsedBody, auth.operatorId, dirs));
    return;
  }
  if (method === 'GET') {
    const reader = operatorFromRequest(db, req.headers as Record<string, string | string[] | undefined>);
    if (!reader) {
      sendJson(res, { status: 401, body: { error: 'operator login required' } });
      return;
    }
    if (segments[1] === 'push' && segments.length === 2) {
      sendJson(res, getPush(db, reader.id));
      return;
    }
  }
  if (method === 'GET' && segments[1] === 'repos' && segments.length === 4 && segments[3] === 'issues') {
    const id = parseId(segments[2]);
    sendJson(res, id === null ? { status: 400, body: { error: 'invalid repo id' } } : await api.listRepoIssues(db, id));
    return;
  }
  if (method === 'GET' && segments[1] === 'goals' && segments[3] === 'previews' && segments.length === 6) {
    const image = previewImage(db, dirs, parseId(segments[2]), parseId(segments[4]), segments[5] as string);
    if (!image) {
      sendJson(res, { status: 404, body: { error: 'preview not found' } });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Content-Length': String(image.length),
      'Cache-Control': 'private, max-age=86400, immutable',
      ...SECURITY_HEADERS,
    });
    res.end(image);
    return;
  }
  sendJson(res, routeRead(db, method, segments, query, dirs));
}

function previewImage(db: DatabaseSync, dirs: WebDirs, goalId: number | null, previewId: number | null, side: string): Buffer | null {
  if (goalId === null || previewId === null || !dirs.dbPath || (side !== 'before' && side !== 'after')) return null;
  const row = db.prepare(`SELECT before_file, after_file FROM goal_previews WHERE id = ? AND goal_id = ?`).get(previewId, goalId) as
    | { before_file: string | null; after_file: string }
    | undefined;
  const name = side === 'before' ? row?.before_file : row?.after_file;
  if (!name) return null;
  const file = resolveContainedPath(path.join(path.dirname(dirs.dbPath), 'previews', String(goalId)), name);
  return file && fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function routeRead(
  db: DatabaseSync,
  method: string,
  segments: string[],
  query: Record<string, string | undefined>,
  dirs: WebDirs,
): api.ApiResult {
  const transcriptsDir = dirs.transcriptsDir;
  if (method !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
  if (segments[1] === 'overview' && segments.length === 2) return api.getOverview(db, transcriptsDir);
  if (segments[1] === 'kanban' && segments.length === 2) return api.getKanban(db);
  if (segments[1] === 'usage' && segments.length === 2) return api.getUsage(db, query);
  if (segments[1] === 'ops' && segments.length === 2) return api.getOps(db, dirs);
  if (segments[1] === 'templates' && segments.length === 2) return api.listTemplates(db);
  if (segments[1] === 'schedules' && segments.length === 2) return api.listSchedules(db);
  if (segments[1] === 'templates' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid template id' } };
    return api.getTemplate(db, id);
  }
  if (segments[1] === 'attention' && segments.length === 2) {
    return { status: 200, body: api.getAttention(db) };
  }
  if (segments[1] === 'inbox' && segments.length === 2) return api.listInbox(db, query);
  if (segments[1] === 'factories' && segments.length === 2) return api.listFactories(db);
  if (segments[1] === 'goals' && segments.length === 2) return api.listGoals(db, query);
  if (segments[1] === 'goals' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.getGoalDetail(db, id);
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'timeline') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return getGoalTimeline(db, id, query['rev']);
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'runs') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.listGoalRuns(db, id);
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'decisions') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.listGoalDecisions(db, id);
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'events') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.listGoalEvents(db, id, query);
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'pr') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.getGoalPr(db, id);
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'diff') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.getGoalDiff(db, id);
  }
  if (segments[1] === 'goals' && segments.length === 5 && segments[3] === 'diff' && segments[4] === 'file') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.getGoalDiffFile(db, id, query['file'] ?? '');
  }
  if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'attachments') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.listAttachments(db, id);
  }
  if (segments[1] === 'goals' && segments.length === 5 && segments[3] === 'attachments') {
    const id = parseId(segments[2]);
    const attId = parseId(segments[4]);
    if (id === null || attId === null) return { status: 400, body: { error: 'invalid id' } };
    return api.getAttachment(db, id, attId, dirs.attachmentsDir);
  }
  if (segments[1] === 'plans' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid plan id' } };
    return api.getPlan(db, id);
  }
  if (segments[1] === 'requests' && segments.length === 2) return api.listRequests(db, query);
  if (segments[1] === 'search' && segments.length === 2) return api.searchTranscripts(db, query);
  if (segments[1] === 'runs' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid run id' } };
    return api.getRun(db, id);
  }
  if (segments[1] === 'runs' && segments.length === 4 && segments[3] === 'messages') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid run id' } };
    return api.listRunMessages(db, id, query, transcriptsDir);
  }
  if (segments[1] === 'accounts' && segments.length === 2) return api.listAccounts(db);
  if (segments[1] === 'accounts' && segments.length === 4 && segments[3] === 'usage') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid account id' } };
    return api.accountUsage(db, id, query);
  }
  if (segments[1] === 'accounts' && segments.length === 4 && segments[3] === 'runs') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid account id' } };
    return api.accountRuns(db, id, query);
  }
  if (segments[1] === 'events' && segments.length === 2) return api.listEvents(db, query);
  if (segments[1] === 'rules' && segments.length === 2) return api.listRules(db);
  if (segments[1] === 'knowledge' && segments.length === 2) return api.listKnowledge(db);
  if (segments[1] === 'repos' && segments.length === 2) return api.listRepos(db);
  if (segments[1] === 'operators' && segments.length === 2) return api.listOperators(db);
  if (segments[1] === 'settings' && segments.length === 2) return api.getSettings(db);
  return { status: 404, body: { error: 'not found' } };
}

async function routeWrite(
  db: DatabaseSync,
  method: string,
  segments: string[],
  _query: Record<string, string | undefined>,
  body: unknown,
  operatorId: number,
  dirs: WebDirs,
): Promise<api.ApiResult> {
  if (segments[1] === 'update' && method === 'POST' && segments.length === 2) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const child = spawn('bash', ['scripts/update.sh'], { cwd: root, detached: true, stdio: 'ignore' });
    child.unref();
    return { status: 202, body: { started: true } };
  }
  if (segments[1] === 'push' && method === 'POST' && segments.length === 2) {
    return createPushSubscription(db, body, operatorId);
  }
  if (segments[1] === 'push' && segments.length >= 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid device id' } };
    if (method === 'DELETE' && segments.length === 3) return deletePushSubscription(db, id, operatorId);
    if (method === 'POST' && segments.length === 4 && segments[3] === 'test') return testPush(db, id, operatorId);
  }
  if (segments[1] === 'plans' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid plan id' } };
    return api.patchPlan(db, id, body, operatorId);
  }
  if (segments[1] === 'decisions' && method === 'POST' && segments.length === 4 && segments[3] === 'override') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid decision id' } };
    return api.overrideDecision(db, id, body, operatorId);
  }
  if (segments[1] === 'inbox' && method === 'POST' && segments.length === 3 && segments[2] === 'batch') {
    return api.batchInbox(db, body, operatorId);
  }
  if (segments[1] === 'schedules' && method === 'POST' && segments.length === 2) return api.createSchedule(db, body, operatorId);
  if (segments[1] === 'schedules' && segments.length >= 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid schedule id' } };
    if (method === 'PATCH' && segments.length === 3) return api.patchSchedule(db, id, body, operatorId);
    if (method === 'DELETE' && segments.length === 3) return api.deleteSchedule(db, id, operatorId);
    if (method === 'POST' && segments.length === 4 && segments[3] === 'run') return api.runSchedule(db, id, operatorId);
  }
  if (segments[1] === 'templates' && method === 'POST' && segments.length === 2) {
    return api.createTemplate(db, body, operatorId);
  }
  if (segments[1] === 'templates' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid template id' } };
    return api.patchTemplate(db, id, body, operatorId);
  }
  if (segments[1] === 'templates' && method === 'DELETE' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid template id' } };
    return api.deleteTemplate(db, id, operatorId);
  }
  if (segments[1] === 'templates' && method === 'POST' && segments.length === 4 && segments[3] === 'use') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid template id' } };
    return api.useTemplate(db, id, body, operatorId);
  }
  if (segments[1] === 'goals' && method === 'POST' && segments.length === 4 && segments[3] === 'attachments') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.createAttachment(db, id, body, operatorId, dirs.attachmentsDir);
  }
  if (segments[1] === 'goals' && method === 'DELETE' && segments.length === 5 && segments[3] === 'attachments') {
    const id = parseId(segments[2]);
    const attId = parseId(segments[4]);
    if (id === null || attId === null) return { status: 400, body: { error: 'invalid id' } };
    return api.deleteAttachment(db, id, attId, operatorId, dirs.attachmentsDir);
  }
  if (segments[1] === 'knowledge' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid knowledge id' } };
    return api.patchKnowledge(db, id, body, operatorId);
  }
  if (segments[1] === 'ops' && method === 'POST' && segments.length === 3 && segments[2] === 'archive') {
    return api.opsArchive(db, dirs.transcriptsDir);
  }
  if (segments[1] === 'ops' && method === 'POST' && segments.length === 3 && segments[2] === 'backup') {
    return api.opsBackup(db, dirs.backupsDir, operatorId);
  }
  if (segments[1] === 'transcripts' && method === 'POST' && segments.length === 3 && segments[2] === 'purge') {
    return api.purgeTranscriptsRoute(db, body, operatorId, dirs.transcriptsDir);
  }
  if (segments[1] === 'goals' && method === 'POST' && segments.length === 2) {
    return api.createGoal(db, body, operatorId, dirs.attachmentsDir);
  }
  if (segments[1] === 'goals' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.patchGoal(db, id, body, operatorId);
  }
  if (segments[1] === 'goals' && method === 'POST' && segments.length === 4 && segments[3] === 'controls') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.goalControl(db, id, body, operatorId);
  }
  if (segments[1] === 'goals' && method === 'POST' && segments.length === 4 && segments[3] === 'comments') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid goal id' } };
    return api.createGoalComment(db, id, body, operatorId);
  }
  if (segments[1] === 'plans' && method === 'POST' && segments.length === 4 && segments[3] === 'approve') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid plan id' } };
    return api.approvePlanRoute(db, id, operatorId);
  }
  if (segments[1] === 'plans' && method === 'POST' && segments.length === 4 && segments[3] === 'reject') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid plan id' } };
    return api.rejectPlanRoute(db, id, body, operatorId);
  }
  if (segments[1] === 'requests' && method === 'POST' && segments.length === 4 && segments[3] === 'answer') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid request id' } };
    return api.answerRequest(db, id, body, operatorId);
  }
  if (segments[1] === 'blocks' && method === 'POST' && segments.length === 4 && segments[3] === 'resolve') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid block id' } };
    return api.resolveBlock(db, id, body, operatorId);
  }
  if (segments[1] === 'factories' && method === 'PATCH' && segments.length === 3) {
    return api.patchFactory(db, segments[2] as string, body, operatorId);
  }
  if (segments[1] === 'factories' && method === 'POST' && segments.length === 4 && segments[3] === 'controls') {
    return api.factoryControl(db, segments[2] as string, body, operatorId);
  }
  if (segments[1] === 'rules' && method === 'POST' && segments.length === 2) {
    return api.createRule(db, body, operatorId);
  }
  if (segments[1] === 'rules' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid rule id' } };
    return api.patchRule(db, id, body, operatorId);
  }
  if (segments[1] === 'knowledge' && method === 'POST' && segments.length === 2) {
    return api.createKnowledge(db, body, operatorId);
  }
  if (segments[1] === 'knowledge' && method === 'POST' && segments.length === 4) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid knowledge id' } };
    return api.knowledgeAction(db, id, segments[3] as string, operatorId);
  }
  if (segments[1] === 'repos' && method === 'POST' && segments.length === 2) {
    return api.createRepo(db, body, operatorId, {
      reposRoot: dirs.dbPath ? path.join(path.dirname(dirs.dbPath), 'repos') : undefined,
    });
  }
  if (segments[1] === 'repos' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid repo id' } };
    return api.patchRepo(db, id, body, operatorId);
  }
  if (segments[1] === 'operators' && method === 'POST' && segments.length === 4 && segments[3] === 'token') {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid operator id' } };
    return api.rotateOperatorToken(db, id, operatorId);
  }
  if (segments[1] === 'operators' && method === 'POST' && segments.length === 2) {
    return api.createOperator(db, body, operatorId);
  }
  if (segments[1] === 'operators' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid operator id' } };
    return api.patchOperator(db, id, body, operatorId);
  }
  if (segments[1] === 'settings' && method === 'PATCH' && segments.length === 2) {
    return api.patchSettings(db, body, operatorId);
  }
  return { status: 404, body: { error: 'not found' } };
}

export async function startWeb(options: WebOptions = {}): Promise<http.Server> {
  const dbPath = resolveWebDbPath(options);
  const db = openDatabase(dbPath);
  const version = ensureWebMigration(db);
  bootstrapOperatorToken(db);
  const transcriptsDir = path.join(path.dirname(dbPath), 'transcripts');
  const attachmentsDir = path.join(path.dirname(dbPath), 'attachments');
  const backupsDir = path.join(path.dirname(dbPath), 'backups');
  const server = createWebServer(db, transcriptsDir, { dbPath, attachmentsDir, backupsDir });
  const port = resolveWebPort(options);
  const host = options.host ?? DEFAULT_WEB_HOST;
  const reusePort = process.platform === 'linux' && process.env['FACTORY_WEB_REUSE_PORT'] !== '0';
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (reusePort && (err.code === 'ENOTSUP' || err.code === 'EINVAL')) {
        server.listen({ port, host }, () => resolve());
        return;
      }
      reject(err);
    });
    server.listen({ port, host, reusePort }, () => resolve());
  });
  startPushNotifier(db);
  console.log(`factory-web ready: db=${dbPath} schema=${version} http://${host}:${port}`);
  const shutdown = (): void => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (process.argv[1]?.endsWith('server.ts')) {
  startWeb().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
