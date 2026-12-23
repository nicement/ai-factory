import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL } from '../shared/db.ts';
import {
  getGoal,
  setGoalStatus,
  insertEvent,
  approvePlan,
  rejectPlan,
} from '../daemon/main.ts';
import type { GoalStatus } from '../shared/types.ts';
import type { ApiResult } from './helpers.ts';
import { parseAttachments, saveAttachment } from './ops.ts';
import { withRunLiveness } from '../shared/liveness.ts';
import { validDateParam, ok, fail, asRecord, reqString, optNumber, optInt, queryInt, humanEvent } from './helpers.ts';

export function listGoals(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const status = query['status'];
  const factory = query['factory'];
  const repo = query['repo'];
  const account = query['account'];
  const operator = query['operator'];
  const from = query['from'];
  const to = query['to'];
  if (status) {
    const valid = goalStatusForFilter(status);
    if (!valid) return fail(400, `invalid status: ${status}`);
    where.push('g.status = ?');
    params.push(valid);
  }
  if (from && !validDateParam(from)) return fail(400, 'from must be a valid date');
  if (to && !validDateParam(to)) return fail(400, 'to must be a valid date');
  if (factory) {
    where.push('g.factory_id = ?');
    params.push(factory);
  }
  if (repo) {
    where.push('r.name = ?');
    params.push(repo);
  }
  if (account) {
    where.push(
      `g.id IN (SELECT goal_id FROM runs WHERE claude_account_id = ?)`,
    );
    params.push(Number(account));
  }
  if (operator) {
    where.push('g.created_by = ?');
    params.push(Number(operator));
  }
  if (from) {
    where.push(`date(g.created_at) >= date(?)`);
    params.push(from);
  }
  if (to) {
    where.push(`date(g.created_at) <= date(?)`);
    params.push(to);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT g.id, g.factory_id, g.repo_id, r.name AS repo_name, g.title, g.body, g.priority,
              g.status, g.budget_usd, g.fix_rounds, g.created_by, g.created_at, g.started_at, g.finished_at,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE goal_id = g.id) AS cost_usd,
              (SELECT COUNT(*) FROM runs WHERE goal_id = g.id) AS run_count,
              (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.status = 'done') AS tasks_done,
              (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id) AS tasks_total,
              (SELECT state FROM pr_checks p WHERE p.goal_id = g.id) AS pr_state
         FROM goals g JOIN repos r ON r.id = g.repo_id
        ${clause}
        ORDER BY g.priority DESC, g.id DESC`,
    )
    .all(...params);
  return ok({ goals: rows });
}

export const GOAL_TITLE_MAX = 60;

export function deriveGoalTitle(body: string): string {
  const line = body
    .split('\n')
    .map((text) => text.replace(/^[\s#>*-]+/, '').trim())
    .find((text) => text.length > 0) ?? '';
  const sentence = /^(.+?[^\d\s])[.!?。](?:\s|$)/.exec(line)?.[1] ?? line;
  const chars = [...sentence];
  return chars.length > GOAL_TITLE_MAX ? `${chars.slice(0, GOAL_TITLE_MAX - 1).join('').trimEnd()}…` : sentence;
}

export function createGoal(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
  attachmentsDir?: string,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const files = parseAttachments(record['attachments']);
  if (typeof files === 'string') return fail(400, files);
  if (files.length > 0 && !attachmentsDir) return fail(400, 'attachments not configured');
  const goalBody = reqString(record, 'body');
  const title = reqString(record, 'title') ?? (goalBody ? deriveGoalTitle(goalBody) : null);
  const repoId = optInt(record, 'repo_id');
  if (!goalBody) return fail(400, 'body is required');
  if (!title) return fail(400, 'title is required');
  if (repoId === null) return fail(400, 'repo_id is required');
  const repo = db.prepare(`SELECT id FROM repos WHERE id = ?`).get(repoId);
  if (!repo) return fail(400, 'repo not found');
  const priority = optInt(record, 'priority') ?? 0;
  const budget = optNumber(record, 'budget_usd');
  const factoryId = reqString(record, 'factory_id');
  if (factoryId !== null) {
    const factory = db.prepare(`SELECT id FROM factories WHERE id = ?`).get(factoryId);
    if (!factory) return fail(400, 'factory not found');
  }
  const goalId = withTransaction(db, () => {
    const row = db
      .prepare(
        `INSERT INTO goals (factory_id, repo_id, title, body, priority, budget_usd, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(factoryId, repoId, title, goalBody, priority, budget, operatorId);
    const id = Number(row.lastInsertRowid);
    if (attachmentsDir) for (const file of files) saveAttachment(db, attachmentsDir, id, file, operatorId);
    const goal = getGoal(db, id);
    if (goal) setGoalStatus(db, goal, 'start');
    humanEvent(db, operatorId, {
      goalId: id,
      kind: 'goal_register',
      message: `goal ${id} registered: ${title}`,
    });
    return id;
  });
  return ok({ goal_id: goalId, title, status: 'queued' }, 201);
}

export function getGoalDetail(db: DatabaseSync, goalId: number): ApiResult {
  const goal = db
    .prepare(
      `SELECT g.id, g.factory_id, g.repo_id, r.name AS repo_name, g.title, g.body, g.priority,
              g.status, g.budget_usd, g.fix_rounds, g.created_by, g.created_at, g.started_at, g.finished_at
         FROM goals g JOIN repos r ON r.id = g.repo_id WHERE g.id = ?`,
    )
    .get(goalId) as Record<string, unknown> | undefined;
  if (!goal) return fail(404, 'goal not found');
  const prCheck = db
    .prepare(`SELECT state, detail, fix_rounds, checked_at FROM pr_checks WHERE goal_id = ?`)
    .get(goalId) as { state: string; detail: string; fix_rounds: number; checked_at: string } | undefined;
  goal['pr_state'] = prCheck?.state ?? null;
  const checks = prCheck ? parseJson<{ checks?: unknown[] }>(prCheck.detail) : null;
  const plans = db
    .prepare(
      `SELECT id, version, summary, body, status, decided_by, decided_note, created_at, decided_at
         FROM plans WHERE goal_id = ? ORDER BY version DESC`,
    )
    .all(goalId);
  const tasks = db
    .prepare(
      `SELECT id, plan_id, key, kind, title, contract, depends_on, status, attempts, branch, worktree_path, started_at, finished_at
         FROM tasks WHERE goal_id = ? AND plan_id = (SELECT MAX(id) FROM plans WHERE goal_id = ?) ORDER BY id`,
    )
    .all(goalId, goalId);
  const decisions = db
    .prepare(
      `SELECT id, topic, choice, rationale, source, status, created_at FROM decisions WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
  const blocks = db
    .prepare(
      `SELECT id, task_id, topic, detail, status, created_at, resolved_at FROM blocks WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
  const artifacts = db
    .prepare(
      `SELECT id, kind, ref, note, created_at FROM artifacts WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
  const requests = db
    .prepare(
      `SELECT id, kind, prompt, status, answer, plan_id, created_at, answered_at FROM human_requests WHERE goal_id = ? ORDER BY created_at`,
    )
    .all(goalId);
  const comments = db
    .prepare(
      `SELECT id, author, body, run_id, answered_at, created_at FROM goal_comments WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
  let messages: unknown[] = [];
  try {
    messages = db
      .prepare(
        `SELECT id, author, kind, body, task_id, run_id, created_at FROM goal_messages WHERE goal_id = ? ORDER BY id`,
      )
      .all(goalId);
  } catch {
    messages = [];
  }
  const cost = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost_usd, COUNT(*) AS runs FROM runs WHERE goal_id = ?`,
    )
    .get(goalId) as { cost_usd: number; runs: number };
  const activeRuns = db
    .prepare(
      `SELECT id, role, model, provider, factory_id, started_at, (SELECT MAX(m.ts) FROM run_messages m WHERE m.run_id = runs.id) AS last_at FROM runs WHERE goal_id = ? AND ended_at IS NULL ORDER BY id`,
    )
    .all(goalId);
  const pendingControls = db
    .prepare(`SELECT id, action, requested_at FROM controls WHERE goal_id = ? AND applied_at IS NULL ORDER BY id`)
    .all(goalId);
  return ok({
    goal,
    previews: db.prepare(`SELECT id, path, device, before_file IS NOT NULL AS has_before, changed, created_at FROM goal_previews WHERE goal_id = ? ORDER BY id`).all(goalId),
    pr_check: prCheck ? { ...prCheck, detail: undefined, checks: checks?.ok ? (checks.value.checks ?? []) : [] } : null,
    pending_controls: pendingControls,
    active_runs: withRunLiveness(activeRuns as Array<Record<string, unknown>>),
    plans,
    tasks,
    decisions,
    blocks,
    artifacts,
    requests,
    comments,
    messages,
    cost_usd: cost.cost_usd,
    run_count: cost.runs,
  });
}

export function patchGoal(
  db: DatabaseSync,
  goalId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const priority = optInt(record, 'priority');
  const budget = optNumber(record, 'budget_usd');
  const title = reqString(record, 'title');
  const goalBody = reqString(record, 'body');
  const factoryId = reqString(record, 'factory_id');
  if (record['archived'] !== undefined) {
    db.prepare(`UPDATE goals SET archived = ? WHERE id = ?`).run(record['archived'] ? 1 : 0, goalId);
  }
  if (priority !== null) {
    db.prepare(`UPDATE goals SET priority = ? WHERE id = ?`).run(priority, goalId);
  }
  if (budget !== null && budget < 0) return fail(400, 'budget_usd must be 0 or more');
  if (budget !== null || record['budget_usd'] === null) {
    db.prepare(`UPDATE goals SET budget_usd = ? WHERE id = ?`).run(budget, goalId);
  }
  if (title !== null) db.prepare(`UPDATE goals SET title = ? WHERE id = ?`).run(title, goalId);
  if (goalBody !== null) {
    db.prepare(`UPDATE goals SET body = ? WHERE id = ?`).run(goalBody, goalId);
  }
  if (factoryId !== null) {
    if (goal.status !== 'queued') return fail(400, 'reassign only while queued');
    const factory = db.prepare(`SELECT id FROM factories WHERE id = ?`).get(factoryId);
    if (!factory) return fail(400, 'factory not found');
    db.prepare(`UPDATE goals SET factory_id = ? WHERE id = ?`).run(factoryId, goalId);
  }
  humanEvent(db, operatorId, {
    goalId,
    kind: 'goal_update',
    message: `goal ${goalId} updated`,
  });
  return ok({ goal_id: goalId });
}

export function goalControl(
  db: DatabaseSync,
  goalId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const action = reqString(record, 'action');
  const valid = ['start', 'pause', 'resume', 'cancel', 'reprioritize', 'reassign', 'retry'];
  if (!action || !valid.includes(action)) return fail(400, 'invalid action');
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const payload = asRecord(record['payload']);
  let payloadText: string | null = null;
  if (payload) payloadText = JSON.stringify(payload);
  else if (typeof record['payload'] === 'string') payloadText = record['payload'] as string;
  if (action === 'resume' && !payloadText) {
    return fail(400, 'resume needs payload.resume_to');
  }
  if (action === 'reprioritize' && !payloadText) {
    return fail(400, 'reprioritize needs payload.priority');
  }
  if (action === 'reassign' && !payloadText) {
    return fail(400, 'reassign needs payload.factory_id');
  }
  const row = db
    .prepare(
      `INSERT INTO controls (goal_id, action, payload, requested_by) VALUES (?, ?, ?, ?)`,
    )
    .run(goalId, action, payloadText, operatorId);
  humanEvent(db, operatorId, {
    goalId,
    kind: 'goal_control',
    message: `goal ${goalId} control ${action}`,
  });
  return ok({ control_id: Number(row.lastInsertRowid) }, 201);
}

export function listGoalRuns(db: DatabaseSync, goalId: number): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const rows = db
    .prepare(
      `SELECT r.id, r.session_id, r.role, r.factory_id, r.claude_account_id,
              a.display_name AS account_name, r.trigger, r.result_subtype, r.result_is_error,
              r.terminal_reason, r.cost_usd, r.cost_source, r.input_tokens, r.output_tokens,
              r.thinking_tokens, r.num_turns, r.started_at, r.ended_at, r.transcript_state,
              r.message_count, r.account_verified,
              (SELECT COUNT(*) FROM run_messages WHERE run_id = r.id) AS stored_messages
         FROM runs r LEFT JOIN claude_accounts a ON a.id = r.claude_account_id
        WHERE r.goal_id = ? ORDER BY r.started_at, r.id`,
    )
    .all(goalId);
  return ok({ runs: rows });
}

export function listGoalDecisions(db: DatabaseSync, goalId: number): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const rows = db
    .prepare(
      `SELECT id, topic, choice, rationale, source, status, reversible, created_at, reviewed_at
         FROM decisions WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
  return ok({ decisions: rows });
}

export function listGoalEvents(
  db: DatabaseSync,
  goalId: number,
  query: Record<string, string | undefined>,
): ApiResult {
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const after = queryInt(query, 'after', 0);
  const rows = db
    .prepare(
      `SELECT id, ts, actor_type, operator_id, run_id, factory_id, kind, message, data
         FROM events WHERE goal_id = ? AND id > ? ORDER BY id ASC LIMIT 500`,
    )
    .all(goalId, after);
  return ok({ events: rows });
}

export function goalStatusForFilter(status: string): GoalStatus | null {
  const valid: GoalStatus[] = [
    'draft',
    'queued',
    'planning',
    'plan_review',
    'running',
    'reviewing',
    'fixing',
    'waiting_human',
    'ready_to_merge',
    'done',
    'paused',
    'limited',
    'failed',
    'cancelled',
  ];
  return valid.includes(status as GoalStatus) ? (status as GoalStatus) : null;
}


export function createGoalComment(
  db: DatabaseSync,
  goalId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const text = reqString(record, 'body');
  if (!text) return fail(400, 'body is required');
  const goal = getGoal(db, goalId);
  if (!goal) return fail(404, 'goal not found');
  const row = db
    .prepare(`INSERT INTO goal_comments (goal_id, author, body) VALUES (?, 'human', ?)`)
    .run(goalId, text);
  humanEvent(db, operatorId, {
    goalId,
    kind: 'goal_comment',
    message: `comment: ${text.slice(0, 200)}`,
  });
  return ok({ comment_id: Number(row.lastInsertRowid) });
}
