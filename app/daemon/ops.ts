import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { transcriptQuota, resolveContainedPath } from './archive.ts';
import { backupFileName, BACKUP_KEEP_DAYS } from './backup.ts';

export const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const ATTACHMENTS_PER_GOAL = 20;

export function formatAttachmentSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface DiffEntry {
  file: string;
  tool: string;
  oldText: string;
  newText: string;
}

function collectDiffObjects(value: unknown, out: DiffEntry[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDiffObjects(item, out);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const record = value as Record<string, unknown>;
  const file = record['file_path'];
  const newText = record['new_string'] ?? record['content'];
  if (typeof file === 'string' && typeof newText === 'string') {
    const oldText = typeof record['old_string'] === 'string' ? (record['old_string'] as string) : '';
    const tool = typeof record['tool'] === 'string' ? (record['tool'] as string) : 'Edit';
    out.push({ file, tool, oldText, newText });
    return;
  }
  for (const item of Object.values(record)) collectDiffObjects(item, out);
}

export function extractDiffEntries(db: DatabaseSync, goalId: number): DiffEntry[] {
  const rows = db
    .prepare(
      `SELECT rm.body FROM run_messages rm JOIN runs r ON r.id = rm.run_id
        WHERE r.goal_id = ? AND rm.tool_name IN ('Edit', 'Write') AND rm.body IS NOT NULL
        ORDER BY r.id, rm.seq`,
    )
    .all(goalId) as Array<{ body: string }>;
  const entries: DiffEntry[] = [];
  for (const row of rows) {
    try {
      collectDiffObjects(JSON.parse(row.body), entries);
    } catch {
      continue;
    }
  }
  return entries;
}

export function purgeTranscripts(
  db: DatabaseSync,
  transcriptsDir: string,
  beforeIso: string,
): { purged: number; filesDeleted: number; filesMissing: number } {
  const rows = db
    .prepare(
      `SELECT id, transcript_path FROM runs
        WHERE transcript_state = 'archived' AND archived_at IS NOT NULL AND archived_at < ?`,
    )
    .all(beforeIso) as Array<{ id: number; transcript_path: string | null }>;
  let purged = 0;
  let filesDeleted = 0;
  let filesMissing = 0;
  for (const row of rows) {
    if (row.transcript_path) {
      const absPath = resolveContainedPath(transcriptsDir, row.transcript_path);
      if (!absPath) {
        filesMissing += 1;
        continue;
      }
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
        filesDeleted += 1;
      } else {
        filesMissing += 1;
      }
    }
    db.prepare(
      `UPDATE runs SET transcript_state = 'missing', transcript_path = NULL,
             transcript_sha256 = NULL, transcript_bytes_raw = NULL, transcript_bytes_gz = NULL
       WHERE id = ?`,
    ).run(row.id);
    purged += 1;
  }
  return { purged, filesDeleted, filesMissing };
}

export function listBackups(backupsDir: string): Array<{ name: string; size_bytes: number; mtime: string }> {
  if (!fs.existsSync(backupsDir)) return [];
  const out: Array<{ name: string; size_bytes: number; mtime: string }> = [];
  for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('factory-') || !entry.name.endsWith('.db')) continue;
    const full = path.join(backupsDir, entry.name);
    const stat = fs.statSync(full);
    out.push({ name: entry.name, size_bytes: stat.size, mtime: stat.mtime.toISOString() });
  }
  out.sort((a, b) => (a.name < b.name ? 1 : -1));
  return out;
}

export function hostStatus(
  db: DatabaseSync,
  dirs: { dbPath?: string; transcriptsDir?: string; backupsDir?: string },
): {
  node_version: string;
  db_size_bytes: number | null;
  transcript_quota: ReturnType<typeof transcriptQuota> | null;
  backups: Array<{ name: string; size_bytes: number; mtime: string }>;
  next_backup_name: string;
  backup_keep_days: number;
  factories: Array<Record<string, unknown>>;
  accounts: Array<Record<string, unknown>>;
} {
  let dbSize: number | null = null;
  if (dirs.dbPath && fs.existsSync(dirs.dbPath)) {
    dbSize = fs.statSync(dirs.dbPath).size;
  }
  const factories = db
    .prepare(
      `SELECT f.id, f.label, f.status, f.max_concurrency, f.daily_budget_usd, f.heartbeat_at,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN ('planning','plan_review','running','reviewing','fixing')) AS active_goals
         FROM factories f ORDER BY f.id`,
    )
    .all() as Array<Record<string, unknown>>;
  const accounts = db
    .prepare(
      `SELECT id, display_name, email, limit_status, limited_until, login_expires_at FROM claude_accounts ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  return {
    node_version: process.version,
    db_size_bytes: dbSize,
    transcript_quota: dirs.transcriptsDir ? transcriptQuota(db, dirs.transcriptsDir) : null,
    backups: dirs.backupsDir ? listBackups(dirs.backupsDir) : [],
    next_backup_name: backupFileName(new Date()),
    backup_keep_days: BACKUP_KEEP_DAYS,
    factories,
    accounts,
  };
}

export function safeAttachmentName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.length > 120 || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    return null;
  }
  return trimmed;
}

export function attachmentPath(attachmentsDir: string, goalId: number, name: string): string {
  const safe = safeAttachmentName(name);
  if (!safe) throw new Error('attachment name is not safe');
  if (!Number.isInteger(goalId) || goalId < 0) throw new Error('goal id is not safe');
  const base = path.resolve(attachmentsDir, String(goalId));
  const resolved = path.resolve(base, safe);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error('attachment path escapes its directory');
  }
  return resolved;
}
