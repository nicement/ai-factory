import type { GoalStatus, TaskStatus } from '../shared/types.ts';
import { parseJson } from '../shared/db.ts';

export const MAX_FIX_ROUNDS = 2;

export function dependenciesDone(
  tasks: Array<{ key: string; status: string; depends_on: string | null }>,
  task: { depends_on: string | null },
): boolean {
  if (!task.depends_on) return true;
  const parsed = parseJson<string[]>(task.depends_on);
  if (!parsed.ok) return false;
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  return parsed.value.every((depKey) => {
    const dep = byKey.get(depKey);
    return dep !== undefined && dep.status === 'done';
  });
}

export type GoalEvent =
  | 'start'
  | 'dispatch'
  | 'submit_plan'
  | 'approve'
  | 'reject'
  | 'all_done_pr'
  | 'all_done_report'
  | 'report_done'
  | 'review_pass'
  | 'review_changes'
  | 'fix_done'
  | 'escalate'
  | 'answer'
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'limit'
  | 'limit_recovered'
  | 'retry_exceeded'
  | 'retry'
  | 'account_mismatch'
  | 'merged'
  | 'owner_fix'
  | 'pr_fix'
  | 'pr_blocked'
  | 'closed_without_merge';

export interface TransitionOptions {

  fixRounds?: number;

  maxFixRounds?: number;

  resumeTo?: GoalStatus;
}

export interface TransitionResult {
  ok: boolean;
  to: GoalStatus;
  reason?: string;
}

const RESUMABLE: ReadonlySet<GoalStatus> = new Set([
  'queued',
  'planning',
  'plan_review',
  'running',
  'reviewing',
  'fixing',
  'ready_to_merge',
]);

export function transition(
  from: GoalStatus,
  event: GoalEvent,
  opts: TransitionOptions = {},
): TransitionResult {

  if (event === 'cancel') {
    if (from === 'done' || from === 'cancelled') return { ok: false, to: from, reason: 'terminal' };
    return { ok: true, to: 'cancelled' };
  }
  if (from === 'cancelled' && event === 'retry') {
    return { ok: true, to: 'queued' };
  }
  if (from === 'done' || from === 'cancelled') {
    return { ok: false, to: from, reason: 'terminal' };
  }

  if (event === 'pause') return { ok: true, to: 'paused' };
  if (event === 'resume') {
    if (from !== 'paused') return { ok: false, to: from, reason: 'not_paused' };
    if (!opts.resumeTo || !RESUMABLE.has(opts.resumeTo)) {
      return { ok: false, to: from, reason: 'resume_to_missing' };
    }
    return { ok: true, to: opts.resumeTo };
  }

  if (event === 'limit') {
    if (
      from === 'planning' ||
      from === 'plan_review' ||
      from === 'running' ||
      from === 'reviewing' ||
      from === 'fixing'
    ) {
      return { ok: true, to: 'limited' };
    }
    return { ok: false, to: from, reason: 'limit_only_while_running' };
  }
  if (event === 'limit_recovered') {
    if (from !== 'limited') return { ok: false, to: from, reason: 'not_limited' };
    if (!opts.resumeTo || !RESUMABLE.has(opts.resumeTo)) {
      return { ok: false, to: from, reason: 'resume_to_missing' };
    }
    return { ok: true, to: opts.resumeTo };
  }

  if (event === 'retry_exceeded' || event === 'account_mismatch') {
    if (from === 'running' || from === 'reviewing' || from === 'fixing' || from === 'planning') {
      return { ok: true, to: 'failed' };
    }
    return { ok: true, to: 'paused' };
  }

  if (event === 'retry') {
    if (from !== 'failed' && from !== 'waiting_human') {
      return { ok: false, to: from, reason: 'retry_only_from_failed_or_waiting' };
    }
    if (!opts.resumeTo || !RESUMABLE.has(opts.resumeTo)) {
      return { ok: false, to: from, reason: 'resume_to_missing' };
    }
    return { ok: true, to: opts.resumeTo };
  }

  if (event === 'escalate') {
    if (
      from === 'planning' ||
      from === 'plan_review' ||
      from === 'running' ||
      from === 'reviewing' ||
      from === 'fixing'
    ) {
      return { ok: true, to: 'waiting_human' };
    }
    return { ok: false, to: from, reason: 'escalate_only_while_running' };
  }
  if (event === 'answer') {
    if (from !== 'waiting_human') return { ok: false, to: from, reason: 'not_waiting_human' };
    if (!opts.resumeTo || !RESUMABLE.has(opts.resumeTo)) {
      return { ok: false, to: from, reason: 'resume_to_missing' };
    }
    return { ok: true, to: opts.resumeTo };
  }
  if (event === 'owner_fix') {
    if (from === 'ready_to_merge' || from === 'reviewing' || from === 'fixing') {
      return { ok: true, to: 'fixing' };
    }
    return { ok: false, to: from, reason: 'owner_fix_only_after_implementation' };
  }

  switch (from) {
    case 'draft':
      return event === 'start'
        ? { ok: true, to: 'queued' }
        : { ok: false, to: from, reason: 'invalid' };
    case 'queued':
      return event === 'dispatch'
        ? { ok: true, to: 'planning' }
        : { ok: false, to: from, reason: 'invalid' };
    case 'planning':
      return event === 'submit_plan'
        ? { ok: true, to: 'plan_review' }
        : { ok: false, to: from, reason: 'invalid' };
    case 'plan_review':
      if (event === 'approve') return { ok: true, to: 'running' };
      if (event === 'reject') return { ok: true, to: 'planning' };
      return { ok: false, to: from, reason: 'invalid' };
    case 'running':
      if (event === 'review_changes') return { ok: true, to: 'fixing' };
      return event === 'all_done_pr' || event === 'all_done_report'
        ? { ok: true, to: 'reviewing' }
        : { ok: false, to: from, reason: 'invalid' };
    case 'reviewing':
      if (event === 'report_done') return { ok: true, to: 'done' };
      if (event === 'review_pass') return { ok: true, to: 'ready_to_merge' };
      if (event === 'review_changes') {
        return (opts.fixRounds ?? 0) >= (opts.maxFixRounds ?? MAX_FIX_ROUNDS)
          ? { ok: true, to: 'waiting_human' }
          : { ok: true, to: 'fixing' };
      }
      return { ok: false, to: from, reason: 'invalid' };
    case 'fixing':
      return event === 'fix_done'
        ? { ok: true, to: 'reviewing' }
        : { ok: false, to: from, reason: 'invalid' };
    case 'ready_to_merge':
      if (event === 'merged') return { ok: true, to: 'done' };
      if (event === 'closed_without_merge' || event === 'pr_blocked') return { ok: true, to: 'waiting_human' };
      if (event === 'pr_fix') return { ok: true, to: 'fixing' };
      return { ok: false, to: from, reason: 'invalid' };
    case 'waiting_human':
      return event === 'merged' ? { ok: true, to: 'done' } : { ok: false, to: from, reason: 'invalid' };
    default:
      return { ok: false, to: from, reason: 'invalid' };
  }
}

export type TaskEvent = 'start' | 'done' | 'fail' | 'block' | 'unblock';
export function taskTransition(
  from: TaskStatus,
  event: TaskEvent,
): { ok: boolean; to: TaskStatus } {
  if (from === 'todo' && event === 'start') return { ok: true, to: 'running' };
  if (from === 'running' && event === 'done') return { ok: true, to: 'done' };
  if (from === 'running' && event === 'fail') return { ok: true, to: 'failed' };
  if (from === 'running' && event === 'block') return { ok: true, to: 'blocked' };
  if (from === 'blocked' && event === 'unblock') return { ok: true, to: 'todo' };
  return { ok: false, to: from };
}
