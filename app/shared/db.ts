import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ACTIVE_GOAL_STATUSES } from './types.ts';

export const ACTIVE_GOAL_STATUS_SQL: string = ACTIVE_GOAL_STATUSES.map((s) => `'${s}'`).join(',');

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { timeout: 5000 });

  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:' && fs.existsSync(path)) {
    fs.chmodSync(path, 0o600);
  }
  return db;
}

export function applyMigration(db: DatabaseSync, version: number, sql: string): void {
  const pragmas: string[] = [];
  const rest: string[] = [];
  for (const line of sql.split('\n')) {
    if (line.trim().toUpperCase().startsWith('PRAGMA')) pragmas.push(line);
    else rest.push(line);
  }
  for (const pragma of pragmas) db.exec(pragma);
  db.exec('BEGIN');
  try {
    db.exec(rest.join('\n'));
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(version);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function parseJson<T>(
  text: string,
): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'invalid JSON' };
  }
}

export function getSchemaVersion(db: DatabaseSync): number {
  try {
    const row = db
      .prepare('SELECT MAX(version) AS v FROM schema_migrations')
      .get() as { v: number | null };
    return row.v ?? 0;
  } catch (err) {
    if (err instanceof Error && err.message.includes('no such table')) return 0;
    throw err;
  }
}

export function migrationPath(version: number): string {
  const name = `${String(version).padStart(3, '0')}_init.sql`;
  return path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'schema',
    'migrations',
    name,
  );
}

export function applyPendingMigrations(db: DatabaseSync, latestVersion: number): number {
  let version = getSchemaVersion(db);
  if (version < 0 || version > latestVersion) {
    throw new Error(`schema version mismatch: db=${version}, expected at most ${latestVersion}`);
  }
  while (version < latestVersion) {
    const next = version + 1;
    const sql = fs.readFileSync(migrationPath(next), 'utf-8');
    applyMigration(db, next, sql);
    version = next;
  }
  return version;
}
