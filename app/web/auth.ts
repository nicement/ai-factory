import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const OPERATOR_COOKIE = 'factory_operator';
export const CSRF_COOKIE = 'factory_csrf';
export const CSRF_HEADER = 'x-csrf-token';
export const OPERATOR_TOKEN_MIN_LENGTH = 32;
export const OPERATOR_TOKEN_VALID_DAYS = 30;
export const OPERATOR_COOKIE_MAX_AGE_SECONDS = OPERATOR_TOKEN_VALID_DAYS * 24 * 60 * 60;
const TOKEN_ACTIVE_SQL = `(token_set_at IS NULL OR datetime(token_set_at) > datetime('now', '-${OPERATOR_TOKEN_VALID_DAYS} days'))`;
export const LOGIN_ATTEMPT_LIMIT = 5;
export const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

export function newOperatorToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashOperatorToken(token: string, salt: string): string {
  return scryptSync(token, salt, 64).toString('hex');
}

export function newCsrfToken(): string {
  return randomBytes(24).toString('hex');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function operatorCookieHeader(token: string): string {
  return `${OPERATOR_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${OPERATOR_COOKIE_MAX_AGE_SECONDS}`;
}

export function csrfCookieHeader(token: string): string {
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; SameSite=Strict; Path=/`;
}

export interface OperatorRow {
  id: number;
  login: string;
  role: string;
  token_hash: string | null;
  token_salt: string | null;
}

export function findOperatorByToken(
  db: DatabaseSync,
  token: string,
): { id: number; login: string; role: string } | null {
  const rows = db
    .prepare(
      `SELECT id, login, role, token_hash, token_salt FROM operators
        WHERE token_hash IS NOT NULL AND token_salt IS NOT NULL AND disabled_at IS NULL AND ${TOKEN_ACTIVE_SQL}`,
    )
    .all() as Array<{ id: number; login: string; role: string; token_hash: string; token_salt: string }>;
  for (const row of rows) {
    const expected = Buffer.from(row.token_hash, 'hex');
    const actual = Buffer.from(hashOperatorToken(token, row.token_salt), 'hex');
    if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
      return { id: row.id, login: row.login, role: row.role };
    }
  }
  return null;
}

export function findOperatorByLogin(db: DatabaseSync, login: string): OperatorRow | null {
  const row = db
    .prepare(
      `SELECT id, login, role, token_hash, token_salt FROM operators WHERE login = ? AND disabled_at IS NULL`,
    )
    .get(login) as OperatorRow | undefined;
  return row ?? null;
}

export function verifyOperatorToken(db: DatabaseSync, login: string, token: string): boolean {
  const operator = db
    .prepare(
      `SELECT token_hash, token_salt FROM operators WHERE login = ? AND disabled_at IS NULL AND ${TOKEN_ACTIVE_SQL}`,
    )
    .get(login) as Pick<OperatorRow, 'token_hash' | 'token_salt'> | undefined;
  if (!operator || !operator.token_hash || !operator.token_salt) return false;
  const expected = Buffer.from(operator.token_hash, 'hex');
  const actual = Buffer.from(hashOperatorToken(token, operator.token_salt), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function setOperatorToken(db: DatabaseSync, operatorId: number, token: string): void {
  const salt = randomBytes(16).toString('hex');
  db.prepare(
    `UPDATE operators SET token_hash = ?, token_salt = ?, token_set_at = datetime('now') WHERE id = ?`,
  ).run(hashOperatorToken(token, salt), salt, operatorId);
}

export function operatorFromRequest(
  db: DatabaseSync,
  headers: Record<string, string | string[] | undefined>,
): { id: number; login: string; role: string } | null {
  const raw = headers['cookie'];
  const cookie = Array.isArray(raw) ? raw.join('; ') : raw;
  const cookies = parseCookies(cookie);
  const token = cookies[OPERATOR_COOKIE];
  if (!token) return null;
  return findOperatorByToken(db, token);
}

export function validCsrfPair(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const rawCookie = headers['cookie'];
  const cookie = Array.isArray(rawCookie) ? rawCookie.join('; ') : rawCookie;
  const cookies = parseCookies(cookie);
  const csrfCookie = cookies[CSRF_COOKIE];
  const rawHeader = headers[CSRF_HEADER];
  const csrfHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  return Boolean(csrfCookie && csrfHeader && csrfCookie === csrfHeader);
}

export function checkWriteAuth(
  db: DatabaseSync,
  headers: Record<string, string | string[] | undefined>,
): { ok: true; operatorId: number; role: string } | { ok: false; status: number; message: string } {
  const operator = operatorFromRequest(db, headers);
  if (!operator) return { ok: false, status: 401, message: 'operator login required' };
  if (!validCsrfPair(headers)) {
    return { ok: false, status: 403, message: 'csrf token required' };
  }
  if (operator.role !== 'owner') {
    return { ok: false, status: 403, message: 'owner role required' };
  }
  return { ok: true, operatorId: operator.id, role: operator.role };
}

const loginAttempts = new Map<string, { count: number; firstAt: number }>();

export function loginAttemptKey(login: string, ip: string): string {
  return `${login}\n${ip}`;
}

export function loginAllowed(login: string, ip: string, now = Date.now()): boolean {
  const entry = loginAttempts.get(loginAttemptKey(login, ip));
  if (!entry) return true;
  if (now - entry.firstAt > LOGIN_ATTEMPT_WINDOW_MS) {
    loginAttempts.delete(loginAttemptKey(login, ip));
    return true;
  }
  return entry.count < LOGIN_ATTEMPT_LIMIT;
}

export function recordLoginFailure(login: string, ip: string, now = Date.now()): void {
  const key = loginAttemptKey(login, ip);
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.firstAt > LOGIN_ATTEMPT_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
}

export function resetLoginAttempts(login: string, ip: string): void {
  loginAttempts.delete(loginAttemptKey(login, ip));
}

export function clearLoginAttempts(): void {
  loginAttempts.clear();
}
