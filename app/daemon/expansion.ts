import type { DatabaseSync } from 'node:sqlite';
import { getSettingBoolean, getSettingNumber, FACTORY2_ENABLED_KEY, MAX_PARALLEL_KEY } from '../shared/settings.ts';

export const FACTORY_1_ID = 'f1';
export const FACTORY_2_ID = 'f2';
export const PILOT_MAX_CONCURRENCY = 4;
export const ACCOUNT_MAX_CONCURRENCY = 4;

export function isFactory2Enabled(db: DatabaseSync): boolean {
  return getSettingBoolean(db, FACTORY2_ENABLED_KEY, false);
}

export function accountMaxConcurrency(db: DatabaseSync): number {
  return getSettingNumber(db, MAX_PARALLEL_KEY, PILOT_MAX_CONCURRENCY);
}

export function enabledFactoryIds(db: DatabaseSync): string[] {
  return isFactory2Enabled(db) ? [FACTORY_1_ID, FACTORY_2_ID] : [FACTORY_1_ID];
}

export function ensureFactories(db: DatabaseSync, accountId: number): string[] {
  db.prepare(
    `INSERT OR IGNORE INTO factories (id, label, expected_account_id, max_concurrency)
     VALUES (?, 'factory 1', ?, 4)`,
  ).run(FACTORY_1_ID, accountId);
  if (isFactory2Enabled(db)) {
    db.prepare(
      `INSERT OR IGNORE INTO factories (id, label, expected_account_id, max_concurrency)
       VALUES (?, 'factory 2', ?, 4)`,
    ).run(FACTORY_2_ID, accountId);
  }
  db.prepare(`UPDATE factories SET max_concurrency = ?`).run(accountMaxConcurrency(db));
  return enabledFactoryIds(db);
}

export function countActiveRuns(db: DatabaseSync, factoryId?: string): number {
  const row =
    factoryId === undefined
      ? (db
          .prepare(`SELECT COUNT(*) AS c FROM runs WHERE ended_at IS NULL`)
          .get() as { c: number })
      : (db
          .prepare(
            `SELECT COUNT(*) AS c FROM runs WHERE ended_at IS NULL AND factory_id = ?`,
          )
          .get(factoryId) as { c: number });
  return row.c;
}

export function canStartRunAccountWide(db: DatabaseSync): boolean {
  return countActiveRuns(db) < accountMaxConcurrency(db);
}

export function canStartRunInFactory(db: DatabaseSync, factoryId: string): boolean {
  const factory = db
    .prepare(`SELECT max_concurrency FROM factories WHERE id = ?`)
    .get(factoryId) as { max_concurrency: number } | undefined;
  if (!factory) return false;
  return countActiveRuns(db, factoryId) < factory.max_concurrency;
}

export interface ApprovedKnowledgeRow {
  id: number;
  title: string;
  body: string;
  scope: string;
}

export function loadApprovedKnowledge(
  db: DatabaseSync,
  repoId: number | null,
): ApprovedKnowledgeRow[] {
  return db
    .prepare(
      `SELECT id, title, body, scope FROM knowledge
        WHERE status = 'approved' AND (scope = 'global' OR repo_id = ?)
        ORDER BY id ASC`,
    )
    .all(repoId) as unknown as ApprovedKnowledgeRow[];
}

export function formatKnowledgeForPrompt(rows: ApprovedKnowledgeRow[]): string {
  if (rows.length === 0) return '';
  const lines = rows.map((r) => `- ${r.title}: ${r.body}`);
  return `Approved knowledge:\n${lines.join('\n')}`;
}

export function knowledgePrompt(db: DatabaseSync, repoId: number | null): string {
  return formatKnowledgeForPrompt(loadApprovedKnowledge(db, repoId));
}
