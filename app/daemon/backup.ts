import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const BACKUP_KEEP_DAYS = 14;
export const BACKUP_EXCLUSIONS: readonly string[] = [
  '.claude/projects',
  '.claude/.credentials.json',
  'claude-tmp',
];

export function backupFileName(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `factory-${year}${month}${day}.db`;
}

export function buildVacuumIntoSql(backupPath: string): string {
  return `VACUUM INTO '${backupPath.replaceAll("'", "''")}'`;
}

export function backupDatabase(
  db: DatabaseSync,
  backupsDir: string,
  now: Date = new Date(),
): { ok: boolean; path: string } {
  fs.mkdirSync(backupsDir, { recursive: true });
  const file = backupFileName(now);
  const absPath = path.join(backupsDir, file);
  db.exec(buildVacuumIntoSql(absPath));
  return { ok: true, path: absPath };
}

export function pruneBackups(
  backupsDir: string,
  keepDays: number = BACKUP_KEEP_DAYS,
  nowMs: number = Date.now(),
): string[] {
  const deleted: string[] = [];
  if (!fs.existsSync(backupsDir)) return deleted;
  const cutoff = nowMs - keepDays * 24 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('factory-') || !entry.name.endsWith('.db')) continue;
    const full = path.join(backupsDir, entry.name);
    if (fs.statSync(full).mtimeMs < cutoff) {
      fs.unlinkSync(full);
      deleted.push(entry.name);
    }
  }
  return deleted;
}

export function buildRsyncCommand(sourceDir: string, destDir: string): string[] {
  const source = sourceDir.endsWith('/') ? sourceDir : `${sourceDir}/`;
  const dest = destDir.endsWith('/') ? destDir : `${destDir}/`;
  return ['rsync', '-a', source, dest];
}

export function buildTranscriptBackupPlan(
  transcriptsDir: string,
  destDir: string,
): { command: string[]; exclusions: readonly string[] } {
  return { command: buildRsyncCommand(transcriptsDir, destDir), exclusions: BACKUP_EXCLUSIONS };
}
