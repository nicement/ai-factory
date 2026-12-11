import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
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
  const columns: Array<{ key: string; label: string; goals: Array<Record<string, unknown>> }> = [];
  for (const column of KANBAN_COLUMNS) {
    columns.push({
      key: column.key,
      label: column.label,
      goals: rows.filter((g) => column.statuses.includes(g['status'] as string)),
    });
  }
  return ok({ columns });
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

export function getGoalDiff(db: DatabaseSync, goalId: number): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const entries = extractDiffEntries(db, goalId);
  return ok({ goal_id: goalId, available: entries.length > 0, entries });
}
