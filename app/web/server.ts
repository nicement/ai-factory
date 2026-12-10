import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyMigration, getSchemaVersion } from '../shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../daemon/main.ts';
import {
  checkWriteAuth,
  findOperatorByLogin,
  hashToken,
  newCsrfToken,
  operatorCookieHeader,
  csrfCookieHeader,
  setOperatorToken,
  parseCookies,
  CSRF_COOKIE,
  OPERATOR_COOKIE,
} from './auth.ts';
import { handleStream } from './sse.ts';
import * as api from './api.ts';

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
  const version = getSchemaVersion(db);
  if (version === LATEST_SCHEMA_VERSION) return version;
  if (version !== 0) {
    throw new Error(`schema version mismatch: db=${version}, expected=${LATEST_SCHEMA_VERSION}`);
  }
  const sqlPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'shared',
    'schema',
    'migrations',
    '001_init.sql',
  );
  const sql = fs.readFileSync(sqlPath, 'utf-8');
  applyMigration(db, 1, sql);
  return 1;
}

export function bootstrapOperatorToken(
  db: DatabaseSync,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const token = env['FACTORY_OPERATOR_TOKEN'];
  if (!token) return false;
  const operator = findOperatorByLogin(db, 'owner');
  if (!operator || operator.token_hash) return false;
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

export function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<string> {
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
  });
  res.end(body);
}

export function parseId(segment: string | undefined): number | null {
  if (segment === undefined) return null;
  const parsed = Number.parseInt(segment, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== segment) return null;
  return parsed;
}

export function createWebServer(db: DatabaseSync, transcriptsDir?: string): http.Server {
  const indexHtml = fs.readFileSync(path.join(publicDir(), 'index.html'), 'utf-8');
  return http.createServer((req, res) => {
    void handleRequest(db, req, res, indexHtml, transcriptsDir).catch((err: unknown) => {
      if (res.writableEnded) return;
      const message = err instanceof Error ? err.message : 'internal error';
      sendJson(res, { status: 500, body: { error: message } });
    });
  });
}

async function handleRequest(
  db: DatabaseSync,
  req: IncomingMessage,
  res: ServerResponse,
  indexHtml: string,
  transcriptsDir?: string,
): Promise<void> {
  const rawUrl = req.url ?? '/';
  const qmark = rawUrl.indexOf('?');
  const pathname = qmark < 0 ? rawUrl : rawUrl.slice(0, qmark);
  const query = parseQuery(qmark < 0 ? '' : rawUrl.slice(qmark + 1));
  const method = req.method ?? 'GET';
  const segments = pathname.split('/').filter((s) => s.length > 0);
  if (method === 'GET' && pathname === '/') {
    const cookies = parseCookies(req.headers['cookie']);
    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(indexHtml, 'utf-8')),
    };
    if (!cookies[CSRF_COOKIE]) {
      headers['Set-Cookie'] = csrfCookieHeader(newCsrfToken());
    }
    res.writeHead(200, headers);
    res.end(indexHtml);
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
    const after = Number.parseInt(query['after'] ?? '0', 10);
    const stop = handleStream(db, res, Number.isFinite(after) ? after : 0);
    req.on('close', stop);
    return;
  }
  let parsedBody: unknown = null;
  if (method === 'POST' || method === 'PATCH') {
    const text = await readBody(req);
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
    const operator = findOperatorByLogin(db, login);
    if (!operator || !operator.token_hash || operator.token_hash !== hashToken(token)) {
      sendJson(res, { status: 401, body: { error: 'invalid login' } });
      return;
    }
    const csrf = newCsrfToken();
    res.setHeader('Set-Cookie', [operatorCookieHeader(token), csrfCookieHeader(csrf)]);
    sendJson(res, {
      status: 200,
      body: { operator_id: operator.id, login: operator.login, role: operator.role },
    });
    return;
  }
  if (method === 'POST' && segments[1] === 'auth' && segments[2] === 'logout') {
    res.setHeader('Set-Cookie', [
      `${OPERATOR_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
      `${CSRF_COOKIE}=; SameSite=Strict; Path=/; Max-Age=0`,
    ]);
    sendJson(res, { status: 200, body: { ok: true } });
    return;
  }
  if (method === 'POST' || method === 'PATCH') {
    const auth = checkWriteAuth(db, req.headers as Record<string, string | string[] | undefined>);
    if (!auth.ok) {
      sendJson(res, { status: auth.status, body: { error: auth.message } });
      return;
    }
    sendJson(res, await routeWrite(db, method, segments, query, parsedBody, auth.operatorId));
    return;
  }
  sendJson(res, routeRead(db, method, segments, query, transcriptsDir));
}

function routeRead(
  db: DatabaseSync,
  method: string,
  segments: string[],
  query: Record<string, string | undefined>,
  transcriptsDir?: string,
): api.ApiResult {
  if (method !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
  if (segments[1] === 'overview' && segments.length === 2) return api.getOverview(db, transcriptsDir);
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
  if (segments[1] === 'plans' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid plan id' } };
    return api.getPlan(db, id);
  }
  if (segments[1] === 'requests' && segments.length === 2) return api.listRequests(db, query);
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
): Promise<api.ApiResult> {
  if (segments[1] === 'goals' && method === 'POST' && segments.length === 2) {
    return api.createGoal(db, body, operatorId);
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
    return api.createRepo(db, body, operatorId);
  }
  if (segments[1] === 'repos' && method === 'PATCH' && segments.length === 3) {
    const id = parseId(segments[2]);
    if (id === null) return { status: 400, body: { error: 'invalid repo id' } };
    return api.patchRepo(db, id, body, operatorId);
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
  const server = createWebServer(db, transcriptsDir);
  const port = resolveWebPort(options);
  const host = options.host ?? DEFAULT_WEB_HOST;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  console.log(`factory-web ready: db=${dbPath} schema=${version} http://${host}:${port}`);
  const shutdown = (): void => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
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
