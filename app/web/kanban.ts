import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  getGoal,
  setGoalStatus,
  insertEvent,
  approvePlan,
  rejectPlan,
} from '../daemon/main.ts';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentPath,
  extractDiffEntries,
  hostStatus,
  purgeTranscripts,
  safeAttachmentName,
} from '../daemon/ops.ts';
import type { ApiResult } from './helpers.ts';
import { ok, fail } from './helpers.ts';

export interface KanbanColumnDef {
  key: string;
  label: string;
  statuses: readonly string[];
}

export const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  { key: 'queued', label: '대기', statuses: ['queued'] },
  { key: 'planning', label: '계획', statuses: ['planning', 'plan_review'] },
  { key: 'running', label: '실행', statuses: ['running'] },
  { key: 'reviewing', label: '검토', statuses: ['reviewing', 'fixing'] },
  { key: 'approval', label: '승인 대기', statuses: ['waiting_human', 'ready_to_merge'] },
  { key: 'closed', label: '종료', statuses: ['done', 'paused', 'limited', 'failed', 'cancelled'] },
];

export function getKanban(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT g.id, g.title, g.status, g.factory_id, r.name AS repo_name, g.priority, g.created_at,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE goal_id = g.id) AS cost_usd
         FROM goals g JOIN repos r ON r.id = g.repo_id
        ORDER BY g.priority DESC, g.id DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  let archivedIds = new Set<number>();
  try {
    const archivedRows = db.prepare(`SELECT id FROM goals WHERE archived = 1`).all() as Array<{ id: number }>;
    archivedIds = new Set(archivedRows.map((r) => r.id));
  } catch {}
  for (const row of rows) row['archived'] = archivedIds.has(row['id'] as number);
  const columns: Array<{ key: string; label: string; goals: Array<Record<string, unknown>> }> = [];
  for (const column of KANBAN_COLUMNS) {
    columns.push({
      key: column.key,
      label: column.label,
      goals: rows.filter((g) => column.statuses.includes(g['status'] as string)),
    });
  }
  return ok({ columns, archived_count: archivedIds.size });
}

export function getGoalPr(db: DatabaseSync, goalId: number): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const artifact = (kind: string): Record<string, unknown> | null => {
    const row = db
      .prepare(
        `SELECT id, kind, ref, note, created_at FROM artifacts
          WHERE goal_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(goalId, kind) as Record<string, unknown> | undefined;
    return row ?? null;
  };
  const mergeRequest = db
    .prepare(
      `SELECT id, status, answer, created_at FROM human_requests
        WHERE goal_id = ? AND kind = 'merge_ready' ORDER BY id DESC LIMIT 1`,
    )
    .get(goalId) as Record<string, unknown> | undefined;
  const mergeReady =
    goal.status === 'ready_to_merge' || mergeRequest?.['status'] === 'open';
  return ok({
    goal_id: goalId,
    status: goal.status,
    pr: artifact('pr'),
    branch: artifact('branch'),
    commit: artifact('commit'),
    review: artifact('review'),
    merge_ready: mergeReady,
    merge_request: mergeRequest ?? null,
    ci_status: null,
  });
}

export interface DiffFileEntry {
  file: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  renamed_from: string | null;
}

export function parseNumstatZ(output: string): DiffFileEntry[] {
  const parts = output.split('\0');
  const files: DiffFileEntry[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (!part) continue;
    const fields = part.split('\t');
    if (fields.length < 3) continue;
    const additions = fields[0] === '-' ? null : Number(fields[0]);
    const deletions = fields[1] === '-' ? null : Number(fields[1]);
    let file = fields.slice(2).join('\t');
    let renamedFrom: string | null = null;
    if (!file) {
      renamedFrom = parts[i + 1] ?? null;
      file = parts[i + 2] ?? '';
      i += 2;
    }
    if (!file) continue;
    files.push({
      file,
      additions: Number.isFinite(additions) ? additions : null,
      deletions: Number.isFinite(deletions) ? deletions : null,
      binary: fields[0] === '-' || fields[1] === '-',
      renamed_from: renamedFrom,
    });
  }
  return files;
}

function diffContext(
  db: DatabaseSync,
  goalId: number,
): { branch: string; localPath: string; defaultBranch: string } | null {
  const goal = getGoal(db, goalId);
  if (!goal) return null;
  const task = db
    .prepare(
      `SELECT branch, worktree_path FROM tasks WHERE goal_id = ? AND kind = 'implement' AND branch IS NOT NULL ORDER BY id LIMIT 1`,
    )
    .get(goalId) as { branch: string; worktree_path: string | null } | undefined;
  const repo = db
    .prepare(`SELECT default_branch, local_path FROM repos WHERE id = ?`)
    .get(goal.repo_id) as { default_branch: string; local_path: string | null } | undefined;
  if (!task || !repo?.local_path) return null;
  return { branch: task.branch, localPath: repo.local_path, defaultBranch: repo.default_branch };
}

function diffManifest(ctx: { branch: string; localPath: string; defaultBranch: string }): {
  stat: string;
  files: DiffFileEntry[];
  head: string | null;
} {
  const range = `origin/${ctx.defaultBranch}...${ctx.branch}`;
  const stat = execFileSync('git', ['-C', ctx.localPath, 'diff', '--stat', range], {
    encoding: 'utf-8',
    timeout: 10000,
  });
  const numstat = execFileSync(
    'git',
    ['-C', ctx.localPath, 'diff', '--numstat', '-z', '-M', '-C', range],
    { encoding: 'utf-8', timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
  );
  let head: string | null = null;
  try {
    head = execFileSync('git', ['-C', ctx.localPath, 'rev-parse', ctx.branch], {
      encoding: 'utf-8',
      timeout: 10000,
    }).trim();
  } catch {
    head = null;
  }
  return { stat, files: parseNumstatZ(numstat), head };
}

export function getGoalDiff(db: DatabaseSync, goalId: number): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const ctx = diffContext(db, goalId);
  if (ctx) {
    try {
      const { stat, files, head } = diffManifest(ctx);
      return ok({
        goal_id: goalId,
        available: files.length > 0,
        source: 'git',
        branch: ctx.branch,
        head,
        stat,
        files,
        entries: [],
      });
    } catch {
      const entries = extractDiffEntries(db, goalId);
      return ok({ goal_id: goalId, available: entries.length > 0, source: 'tools', entries, files: [] });
    }
  }
  const entries = extractDiffEntries(db, goalId);
  return ok({ goal_id: goalId, available: entries.length > 0, source: 'tools', entries, files: [] });
}

export const DIFF_PATCH_MAX_CHARS = 20000;

export function getGoalDiffFile(db: DatabaseSync, goalId: number, file: string): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  if (!file) return fail(400, 'file is required');
  const ctx = diffContext(db, goalId);
  if (!ctx) return fail(404, 'diff not available');
  let manifest: ReturnType<typeof diffManifest>;
  try {
    manifest = diffManifest(ctx);
  } catch {
    return fail(404, 'diff not available');
  }
  const entry = manifest.files.find((f) => f.file === file);
  if (!entry) return fail(404, 'file not in diff');
  const range = `origin/${ctx.defaultBranch}...${ctx.branch}`;
  let patch = '';
  try {
    patch = execFileSync(
      'git',
      ['-C', ctx.localPath, 'diff', '-M', '-C', range, '--', file],
      { encoding: 'utf-8', timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
    );
  } catch (err) {
    const stdout = (err as { stdout?: unknown }).stdout;
    if (typeof stdout !== 'string' || !stdout) return fail(500, 'diff failed');
    patch = stdout;
  }
  const truncated = patch.length > DIFF_PATCH_MAX_CHARS;
  return ok({
    goal_id: goalId,
    file,
    head: manifest.head,
    binary: entry.binary,
    patch: truncated ? patch.slice(0, DIFF_PATCH_MAX_CHARS) : patch,
    truncated,
    total_chars: patch.length,
  });
}
