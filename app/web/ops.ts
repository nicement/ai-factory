import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  getGoal,
  setGoalStatus,
  insertEvent,
  approvePlan,
  rejectPlan,
} from '../daemon/main.ts';
import { archiveEligibleRuns, readArchivedRun, transcriptQuota } from '../daemon/archive.ts';
import { backupDatabase, pruneBackups } from '../daemon/backup.ts';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentPath,
  extractDiffEntries,
  hostStatus,
  purgeTranscripts,
  safeAttachmentName,
} from '../daemon/ops.ts';
import type { ApiResult } from './helpers.ts';
import { ok, fail, asRecord, reqString, optNumber, optInt, humanEvent } from './helpers.ts';
import { createGoal } from './goals.ts';
import { scanCleanupCandidates, deleteSafeCleanupCandidates } from '../daemon/cleanup.ts';

export function getOps(
  db: DatabaseSync,
  dirs: { dbPath?: string; transcriptsDir?: string; backupsDir?: string },
): ApiResult {
  const workRoot =
    process.env['FACTORY_WORK_ROOT'] ?? path.join(process.cwd(), 'data', 'worktrees');
  let cleanupCandidates: ReturnType<typeof scanCleanupCandidates> = [];
  try {
    cleanupCandidates = scanCleanupCandidates(db, workRoot);
  } catch {
    cleanupCandidates = [];
  }
  return ok({ ...hostStatus(db, dirs), cleanup_candidates: cleanupCandidates });
}

export function listTemplates(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT t.id, t.title, t.body, t.repo_id, r.name AS repo_name, t.priority, t.budget_usd,
              t.created_by, t.created_at FROM goal_templates t
         LEFT JOIN repos r ON r.id = t.repo_id ORDER BY t.id`,
    )
    .all();
  return ok({ templates: rows });
}

export function getTemplate(db: DatabaseSync, templateId: number): ApiResult {
  const row = db
    .prepare(`SELECT * FROM goal_templates WHERE id = ?`)
    .get(templateId) as Record<string, unknown> | undefined;
  if (!row) return fail(404, 'template not found');
  return ok({ template: row });
}

export function createTemplate(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const title = reqString(record, 'title');
  const templateBody = reqString(record, 'body');
  const repoId = optInt(record, 'repo_id');
  if (!title) return fail(400, 'title is required');
  if (!templateBody) return fail(400, 'body is required');
  if (repoId !== null) {
    const repo = db.prepare(`SELECT id FROM repos WHERE id = ?`).get(repoId);
    if (!repo) return fail(400, 'repo not found');
  }
  const priority = optInt(record, 'priority') ?? 0;
  const budget = optNumber(record, 'budget_usd');
  const row = db
    .prepare(
      `INSERT INTO goal_templates (title, body, repo_id, priority, budget_usd, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(title, templateBody, repoId, priority, budget, operatorId);
  const templateId = Number(row.lastInsertRowid);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'template_create',
    message: `template ${templateId} created: ${title}`,
  });
  return ok({ template_id: templateId }, 201);
}

export function patchTemplate(
  db: DatabaseSync,
  templateId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const row = db.prepare(`SELECT id FROM goal_templates WHERE id = ?`).get(templateId);
  if (!row) return fail(404, 'template not found');
  const title = reqString(record, 'title');
  const templateBody = reqString(record, 'body');
  const repoId = optInt(record, 'repo_id');
  const priority = optInt(record, 'priority');
  const budget = optNumber(record, 'budget_usd');
  if (repoId !== null) {
    const repo = db.prepare(`SELECT id FROM repos WHERE id = ?`).get(repoId);
    if (!repo) return fail(400, 'repo not found');
  }
  db.prepare(
    `UPDATE goal_templates SET
       title = COALESCE(?, title), body = COALESCE(?, body), repo_id = COALESCE(?, repo_id),
       priority = COALESCE(?, priority), budget_usd = COALESCE(?, budget_usd)
     WHERE id = ?`,
  ).run(title, templateBody, repoId, priority, budget, templateId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'template_update',
    message: `template ${templateId} updated`,
  });
  return ok({ template_id: templateId });
}

export function deleteTemplate(
  db: DatabaseSync,
  templateId: number,
  operatorId: number,
): ApiResult {
  const row = db.prepare(`SELECT id FROM goal_templates WHERE id = ?`).get(templateId);
  if (!row) return fail(404, 'template not found');
  db.prepare(`DELETE FROM goal_templates WHERE id = ?`).run(templateId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'template_delete',
    message: `template ${templateId} deleted`,
  });
  return ok({ template_id: templateId });
}

export function useTemplate(
  db: DatabaseSync,
  templateId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const template = db
    .prepare(`SELECT * FROM goal_templates WHERE id = ?`)
    .get(templateId) as Record<string, unknown> | undefined;
  if (!template) return fail(404, 'template not found');
  const record = asRecord(body);
  const repoId = record ? optInt(record, 'repo_id') : null;
  const resolvedRepo = repoId ?? (template['repo_id'] as number | null);
  if (resolvedRepo === null || resolvedRepo === undefined) {
    return fail(400, 'repo_id is required');
  }
  return createGoal(
    db,
    {
      title: template['title'],
      body: template['body'],
      repo_id: resolvedRepo,
      priority: template['priority'],
      budget_usd: template['budget_usd'],
    },
    operatorId,
  );
}

export function listAttachments(db: DatabaseSync, goalId: number): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const rows = db
    .prepare(
      `SELECT id, goal_id, name, size_bytes, created_by, created_at
         FROM goal_attachments WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
  return ok({ attachments: rows });
}

export function createAttachment(
  db: DatabaseSync,
  goalId: number,
  body: unknown,
  operatorId: number,
  attachmentsDir?: string,
): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  if (!attachmentsDir) return fail(400, 'attachments not configured');
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const name = typeof record['name'] === 'string' ? safeAttachmentName(record['name'] as string) : null;
  if (!name) return fail(400, 'a safe file name is required');
  if (typeof record['content_base64'] !== 'string' || !(record['content_base64'] as string)) {
    return fail(400, 'content_base64 is required');
  }
  const bytes = Buffer.from(record['content_base64'] as string, 'base64');
  if (bytes.length === 0) return fail(400, 'content is empty');
  if (bytes.length > ATTACHMENT_MAX_BYTES) return fail(400, 'attachment is too large');
  const dir = path.join(attachmentsDir, String(goalId));
  const filePath = attachmentPath(attachmentsDir, goalId, name);
  if (fs.existsSync(filePath)) return fail(400, 'attachment already exists');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, bytes, { mode: 0o600 });
  const row = db
    .prepare(
      `INSERT INTO goal_attachments (goal_id, name, size_bytes, created_by) VALUES (?, ?, ?, ?)`,
    )
    .run(goalId, name, bytes.length, operatorId);
  humanEvent(db, operatorId, {
    goalId,
    kind: 'attachment_add',
    message: `attachment ${name} added to goal ${goalId}`,
  });
  return ok({ attachment_id: Number(row.lastInsertRowid), name, size_bytes: bytes.length }, 201);
}

export function containedAttachmentPath(
  attachmentsDir: string,
  goalId: number,
  name: string,
): string | null {
  const safe = safeAttachmentName(name);
  if (!safe) return null;
  const base = path.resolve(attachmentsDir, String(goalId));
  const abs = path.resolve(attachmentPath(attachmentsDir, goalId, safe));
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

export function getAttachment(
  db: DatabaseSync,
  goalId: number,
  attachmentId: number,
  attachmentsDir?: string,
): ApiResult {
  const row = db
    .prepare(`SELECT id, goal_id, name, size_bytes FROM goal_attachments WHERE id = ? AND goal_id = ?`)
    .get(attachmentId, goalId) as
    | { id: number; goal_id: number; name: string; size_bytes: number }
    | undefined;
  if (!row) return fail(404, 'attachment not found');
  if (!attachmentsDir) return fail(400, 'attachments not configured');
  const filePath = containedAttachmentPath(attachmentsDir, goalId, row.name);
  if (!filePath) return fail(400, 'invalid attachment name');
  if (!fs.existsSync(filePath)) return fail(404, 'attachment file missing');
  const content = fs.readFileSync(filePath).toString('base64');
  return ok({ attachment_id: row.id, name: row.name, size_bytes: row.size_bytes, content_base64: content });
}

export function deleteAttachment(
  db: DatabaseSync,
  goalId: number,
  attachmentId: number,
  operatorId: number,
  attachmentsDir?: string,
): ApiResult {
  const row = db
    .prepare(`SELECT id, goal_id, name FROM goal_attachments WHERE id = ? AND goal_id = ?`)
    .get(attachmentId, goalId) as { id: number; goal_id: number; name: string } | undefined;
  if (!row) return fail(404, 'attachment not found');
  if (attachmentsDir) {
    const filePath = containedAttachmentPath(attachmentsDir, goalId, row.name);
    if (!filePath) return fail(400, 'invalid attachment name');
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  db.prepare(`DELETE FROM goal_attachments WHERE id = ?`).run(attachmentId);
  humanEvent(db, operatorId, {
    goalId,
    kind: 'attachment_delete',
    message: `attachment ${row.name} removed from goal ${goalId}`,
  });
  return ok({ attachment_id: attachmentId });
}

export function opsArchive(db: DatabaseSync, transcriptsDir?: string): ApiResult {
  if (!transcriptsDir) return fail(400, 'transcripts not configured');
  const result = archiveEligibleRuns(db, transcriptsDir);
  return ok({ archived: result.archived, skipped: result.skipped });
}

export function opsBackup(
  db: DatabaseSync,
  backupsDir: string | undefined,
  operatorId: number,
): ApiResult {
  if (!backupsDir) return fail(400, 'backups not configured');
  const result = backupDatabase(db, backupsDir);
  const pruned = pruneBackups(backupsDir);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'backup_run',
    message: `backup written: ${result.path}, pruned ${pruned.length}`,
  });
  return ok({ path: result.path, pruned });
}

export function purgeTranscriptsRoute(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
  transcriptsDir?: string,
): ApiResult {
  if (!transcriptsDir) return fail(400, 'transcripts not configured');
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const before = reqString(record, 'before');
  if (!before || Number.isNaN(Date.parse(before))) {
    return fail(400, 'before must be an ISO date');
  }
  const control = db
    .prepare(
      `INSERT INTO controls (goal_id, action, payload, requested_by) VALUES (NULL, 'purge_transcripts', ?, ?)`,
    )
    .run(JSON.stringify({ before }), operatorId);
  const controlId = Number(control.lastInsertRowid);
  const result = purgeTranscripts(db, transcriptsDir, before);
  db.prepare(
    `UPDATE controls SET applied_at = datetime('now'), result = ? WHERE id = ?`,
  ).run(JSON.stringify(result), controlId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'transcript_purge',
    message: `transcripts before ${before} purged: ${result.purged} runs`,
  });
  return ok({ control_id: controlId, ...result });
}

export function opsCleanup(db: DatabaseSync): ApiResult {
  const workRoot =
    process.env['FACTORY_WORK_ROOT'] ?? path.join(process.cwd(), 'data', 'worktrees');
  const result = deleteSafeCleanupCandidates(db, workRoot);
  return ok({ deleted: result.deleted.length, skipped: result.skipped.length });
}
