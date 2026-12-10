import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { REDACTION_RULES_VERSION } from './redact.ts';

export const ARCHIVE_AFTER_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TRANSCRIPT_QUOTA_GB = 20;
export const QUOTA_WARN_RATIO = 0.8;
export const QUOTA_BLOCK_RATIO = 0.95;

export type QuotaLevel = 'ok' | 'warn' | 'block';

export interface ArchiveHeader {
  kind: 'header';
  run_id: number;
  session_id: string | null;
  goal_id: number;
  task_id: number | null;
  role: string;
  factory_id: string;
  claude_account_key: string | null;
  sdk_version: string | null;
  cli_version: string | null;
  started_at: string;
  redaction_rules_version: number;
}

export interface ArchivedMessage {
  seq: number;
  type: string;
  subtype: string | null;
  tool_name: string | null;
  tool_use_id: string | null;
  is_error: number;
  body: unknown;
}

export interface ArchiveResult {
  ok: boolean;
  reason?: string;
  path?: string;
  sha256?: string;
  bytesRaw?: number;
  bytesGz?: number;
  messages?: number;
}

export function parseSqliteTs(value: string): number {
  return Date.parse(value.replace(' ', 'T') + 'Z');
}

export function getSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function getSettingNumber(db: DatabaseSync, key: string, fallback: number): number {
  const raw = getSetting(db, key);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveContainedPath(baseDir: string, relPath: string): string | null {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relPath);
  if (resolved === base || resolved.startsWith(base + path.sep)) return resolved;
  return null;
}

function archivePath(transcriptsDir: string, startedAt: string, runId: number): string {
  const date = new Date(parseSqliteTs(startedAt));
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return path.join(year, month, `run-${runId}.jsonl.gz`);
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  if (!fs.existsSync(dir)) return total;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

export function transcriptQuota(
  db: DatabaseSync,
  transcriptsDir: string,
): {
  usedBytes: number;
  quotaBytes: number;
  ratio: number;
  level: QuotaLevel;
  quotaGb: number;
} {
  const quotaGb = getSettingNumber(db, 'transcript_quota_gb', DEFAULT_TRANSCRIPT_QUOTA_GB);
  const quotaBytes = quotaGb * 1024 * 1024 * 1024;
  const gzBytes = dirSizeBytes(transcriptsDir);
  const live = db
    .prepare(`SELECT COALESCE(SUM(bytes_raw), 0) AS s FROM run_messages WHERE body IS NOT NULL`)
    .get() as { s: number };
  const usedBytes = gzBytes + live.s;
  const ratio = quotaBytes > 0 ? usedBytes / quotaBytes : 0;
  const level: QuotaLevel =
    ratio >= QUOTA_BLOCK_RATIO ? 'block' : ratio >= QUOTA_WARN_RATIO ? 'warn' : 'ok';
  return { usedBytes, quotaBytes, ratio, level, quotaGb };
}

interface RunArchiveRow {
  id: number;
  session_id: string | null;
  goal_id: number;
  task_id: number | null;
  role: string;
  factory_id: string;
  sdk_version: string | null;
  cli_version: string | null;
  started_at: string;
  ended_at: string | null;
  transcript_state: string;
  transcript_path: string | null;
  transcript_sha256: string | null;
  goal_status: string;
  account_key: string | null;
}

export function isArchivable(
  row: { transcript_state: string; ended_at: string | null; goal_status: string },
  nowMs: number = Date.now(),
): { ok: boolean; reason?: string } {
  if (row.transcript_state !== 'live' && row.transcript_state !== 'hot') {
    return { ok: false, reason: 'not_archivable' };
  }
  if (!row.ended_at) return { ok: false, reason: 'run_not_ended' };
  if (row.goal_status === 'done' || row.goal_status === 'cancelled' || row.goal_status === 'failed') {
    return { ok: true };
  }
  if (parseSqliteTs(row.ended_at) + ARCHIVE_AFTER_MS <= nowMs) return { ok: true };
  return { ok: false, reason: 'too_recent' };
}

export function archiveRun(
  db: DatabaseSync,
  runId: number,
  transcriptsDir: string,
  nowMs: number = Date.now(),
): ArchiveResult {
  const row = db
    .prepare(
      `SELECT r.id, r.session_id, r.goal_id, r.task_id, r.role, r.factory_id,
              r.sdk_version, r.cli_version, r.started_at, r.ended_at,
              r.transcript_state, r.transcript_path, r.transcript_sha256,
              g.status AS goal_status, a.account_key AS account_key
         FROM runs r JOIN goals g ON g.id = r.goal_id
         LEFT JOIN claude_accounts a ON a.id = r.claude_account_id
        WHERE r.id = ?`,
    )
    .get(runId) as RunArchiveRow | undefined;
  if (!row) return { ok: false, reason: 'run_not_found' };
  const eligible = isArchivable(row, nowMs);
  if (!eligible.ok) return { ok: false, reason: eligible.reason };
  const messages = db
    .prepare(
      `SELECT seq, type, subtype, tool_name, tool_use_id, is_error, bytes_raw, body
         FROM run_messages WHERE run_id = ? ORDER BY seq ASC`,
    )
    .all(runId) as Array<{
    seq: number;
    type: string;
    subtype: string | null;
    tool_name: string | null;
    tool_use_id: string | null;
    is_error: number;
    bytes_raw: number;
    body: string | null;
  }>;
  if (messages.some((m) => m.body === null)) return { ok: false, reason: 'already_archived' };
  const header: ArchiveHeader = {
    kind: 'header',
    run_id: row.id,
    session_id: row.session_id,
    goal_id: row.goal_id,
    task_id: row.task_id,
    role: row.role,
    factory_id: row.factory_id,
    claude_account_key: row.account_key,
    sdk_version: row.sdk_version,
    cli_version: row.cli_version,
    started_at: row.started_at,
    redaction_rules_version: REDACTION_RULES_VERSION,
  };
  const lines: string[] = [JSON.stringify(header)];
  for (const m of messages) {
    let body: unknown = null;
    try {
      body = JSON.parse(m.body ?? 'null') as unknown;
    } catch {
      body = m.body;
    }
    const archived: ArchivedMessage = {
      seq: m.seq,
      type: m.type,
      subtype: m.subtype,
      tool_name: m.tool_name,
      tool_use_id: m.tool_use_id,
      is_error: m.is_error,
      body,
    };
    lines.push(JSON.stringify(archived));
  }
  const gz = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf-8'));
  const relPath = archivePath(transcriptsDir, row.started_at, runId);
  const absPath = path.join(transcriptsDir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${absPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, gz, { mode: 0o440 });
  fs.renameSync(tmpPath, absPath);
  const sha256 = crypto.createHash('sha256').update(gz).digest('hex');
  const bytesRaw = messages.reduce((sum, m) => sum + m.bytes_raw, 0);
  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE runs SET transcript_state = 'archived', transcript_path = ?,
             transcript_sha256 = ?, transcript_bytes_raw = ?, transcript_bytes_gz = ?,
             message_count = ?, archived_at = datetime('now') WHERE id = ?`,
    ).run(relPath, sha256, bytesRaw, gz.length, messages.length, runId);
    db.prepare(`UPDATE run_messages SET body = NULL WHERE run_id = ?`).run(runId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    try {
      fs.unlinkSync(absPath);
    } catch {
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
  return { ok: true, path: relPath, sha256, bytesRaw, bytesGz: gz.length, messages: messages.length };
}

export function archiveEligibleRuns(
  db: DatabaseSync,
  transcriptsDir: string,
  nowMs: number = Date.now(),
): { archived: number[]; skipped: number } {
  const rows = db
    .prepare(
      `SELECT r.id, r.transcript_state, r.ended_at, g.status AS goal_status
         FROM runs r JOIN goals g ON g.id = r.goal_id
        WHERE r.transcript_state = 'hot' AND r.ended_at IS NOT NULL`,
    )
    .all() as Array<{ id: number; transcript_state: string; ended_at: string | null; goal_status: string }>;
  const archived: number[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (!isArchivable(row, nowMs).ok) {
      skipped += 1;
      continue;
    }
    const result = archiveRun(db, row.id, transcriptsDir, nowMs);
    if (result.ok) archived.push(row.id);
    else skipped += 1;
  }
  return { archived, skipped };
}

export function readArchivedRun(
  db: DatabaseSync,
  runId: number,
  transcriptsDir: string,
): { ok: boolean; reason?: string; header?: ArchiveHeader; messages?: ArchivedMessage[]; sha256?: string } {
  const row = db
    .prepare(`SELECT transcript_state, transcript_path, transcript_sha256 FROM runs WHERE id = ?`)
    .get(runId) as
    | { transcript_state: string; transcript_path: string | null; transcript_sha256: string | null }
    | undefined;
  if (!row) return { ok: false, reason: 'run_not_found' };
  if (row.transcript_state !== 'archived' || !row.transcript_path) {
    return { ok: false, reason: 'not_archived' };
  }
  const absPath = resolveContainedPath(transcriptsDir, row.transcript_path);
  if (!absPath) return { ok: false, reason: 'path_escape' };
  if (!fs.existsSync(absPath)) return { ok: false, reason: 'file_missing' };
  const gz = fs.readFileSync(absPath);
  const sha256 = crypto.createHash('sha256').update(gz).digest('hex');
  if (row.transcript_sha256 && sha256 !== row.transcript_sha256) {
    return { ok: false, reason: 'hash_mismatch', sha256 };
  }
  const text = zlib.gunzipSync(gz).toString('utf-8');
  const lines = text.split('\n').filter((line) => line.length > 0);
  if (lines.length === 0) return { ok: false, reason: 'empty_archive' };
  const header = JSON.parse(lines[0] as string) as ArchiveHeader;
  const messages = lines.slice(1).map((line) => JSON.parse(line) as ArchivedMessage);
  return { ok: true, header, messages, sha256 };
}

export function verifyArchive(
  db: DatabaseSync,
  runId: number,
  transcriptsDir: string,
): { ok: boolean; reason?: string } {
  const result = readArchivedRun(db, runId, transcriptsDir);
  if (!result.ok) return { ok: false, reason: result.reason };
  return { ok: true };
}
