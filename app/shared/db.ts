import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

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

export function getSchemaVersion(db: DatabaseSync): number {
  try {
    const row = db
      .prepare('SELECT MAX(version) AS v FROM schema_migrations')
      .get() as { v: number | null };
    return row.v ?? 0;
  } catch {

    return 0;
  }
}
