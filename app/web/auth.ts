import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const OPERATOR_COOKIE = 'factory_operator';
export const CSRF_COOKIE = 'factory_csrf';
export const CSRF_HEADER = 'x-csrf-token';

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf-8').digest('hex');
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
    if (name) out[name] = decodeURIComponent(value);
  }
  return out;
}

export function operatorCookieHeader(token: string): string {
  return `${OPERATOR_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
}

export function csrfCookieHeader(token: string): string {
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; SameSite=Strict; Path=/`;
}

export function findOperatorByToken(
  db: DatabaseSync,
  token: string,
): { id: number; login: string; role: string } | null {
  const row = db
    .prepare(
      `SELECT id, login, role FROM operators WHERE token_hash = ? AND disabled_at IS NULL`,
    )
    .get(hashToken(token)) as { id: number; login: string; role: string } | undefined;
  return row ?? null;
}

export function findOperatorByLogin(
  db: DatabaseSync,
  login: string,
): { id: number; login: string; role: string; token_hash: string | null } | null {
  const row = db
    .prepare(
      `SELECT id, login, role, token_hash FROM operators WHERE login = ? AND disabled_at IS NULL`,
    )
    .get(login) as
    | { id: number; login: string; role: string; token_hash: string | null }
    | undefined;
  return row ?? null;
}

export function setOperatorToken(db: DatabaseSync, operatorId: number, token: string): void {
  db.prepare(`UPDATE operators SET token_hash = ? WHERE id = ?`).run(hashToken(token), operatorId);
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

export function checkWriteAuth(
  db: DatabaseSync,
  headers: Record<string, string | string[] | undefined>,
): { ok: true; operatorId: number } | { ok: false; status: number; message: string } {
  const operator = operatorFromRequest(db, headers);
  if (!operator) return { ok: false, status: 401, message: 'operator login required' };
  const rawCookie = headers['cookie'];
  const cookie = Array.isArray(rawCookie) ? rawCookie.join('; ') : rawCookie;
  const cookies = parseCookies(cookie);
  const csrfCookie = cookies[CSRF_COOKIE];
  const rawHeader = headers[CSRF_HEADER];
  const csrfHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
    return { ok: false, status: 403, message: 'csrf token required' };
  }
  return { ok: true, operatorId: operator.id };
}
