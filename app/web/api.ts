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
import { validatePlanSubmission } from '../daemon/tools.ts';
import type { PlanSubmissionDraft } from '../daemon/tools.ts';
import type { GoalStatus } from '../shared/types.ts';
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
import {
  accountMaxConcurrency,
  countActiveRuns,
  enabledFactoryIds,
  isFactory2Enabled,
} from '../daemon/expansion.ts';
import { newOperatorToken, setOperatorToken, OPERATOR_TOKEN_VALID_DAYS } from './auth.ts';

export interface ApiResult {
  status: number;
  body: unknown;
}

export function ok(body: unknown, status = 200): ApiResult {
  return { status, body };
}

export function fail(status: number, message: string): ApiResult {
  return { status, body: { error: message } };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function reqString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim();
}

export function optNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

export function optInt(record: Record<string, unknown>, key: string): number | null {
  const value = optNumber(record, key);
  if (value === null) return null;
  return Math.trunc(value);
}

export function queryInt(
  query: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = query[key];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function humanEvent(
  db: DatabaseSync,
  operatorId: number,
  input: { goalId?: number | null; kind: string; message: string; data?: unknown },
): void {
  insertEvent(db, {
    actorType: 'human',
    operatorId,
    goalId: input.goalId ?? null,
    kind: input.kind,
    message: input.message,
    data: input.data,
  });
}

export function daysUntilExpiry(
  expiresAt: string | null | undefined,
  now = Date.now(),
): number | null {
  if (!expiresAt) return null;
  const text = expiresAt.includes('T') ? expiresAt : `${expiresAt.replace(' ', 'T')}Z`;
  const t = Date.parse(text);
  if (Number.isNaN(t)) return null;
  const startOfDay = (ms: number): number => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  return Math.round((startOfDay(t) - startOfDay(now)) / 86400000);
}

export function getAttention(db: DatabaseSync): {
  total: number;
  plan_approval: number;
  question: number;
  block: number;
  merge_ready: number;
  warning: number;
  knowledge: number;
  oldest_open_at: string | null;
} {
  const counts = db
    .prepare(
      `SELECT kind, COUNT(*) AS c FROM human_requests WHERE status = 'open' GROUP BY kind`,
    )
    .all() as Array<{ kind: string; c: number }>;
  const byKind: Record<string, number> = {};
  for (const row of counts) byKind[row.kind] = row.c;
  const blockRow = db
    .prepare(`SELECT COUNT(*) AS c FROM blocks WHERE status = 'open'`)
    .get() as { c: number };
  const knowledgeRow = db
    .prepare(`SELECT COUNT(*) AS c FROM knowledge WHERE status = 'proposed'`)
    .get() as { c: number };
  const oldest = db
    .prepare(
      `SELECT MIN(created_at) AS t FROM (
         SELECT created_at FROM human_requests WHERE status = 'open'
         UNION ALL SELECT created_at FROM blocks WHERE status = 'open'
         UNION ALL SELECT created_at FROM knowledge WHERE status = 'proposed'
       )`,
    )
    .get() as { t: string | null };
  const total =
    (byKind['plan_approval'] ?? 0) +
    (byKind['question'] ?? 0) +
    blockRow.c +
    (byKind['merge_ready'] ?? 0) +
    (byKind['account_mismatch'] ?? 0) +
    knowledgeRow.c;
  return {
    total,
    plan_approval: byKind['plan_approval'] ?? 0,
    question: byKind['question'] ?? 0,
    block: blockRow.c,
    merge_ready: byKind['merge_ready'] ?? 0,
    warning: byKind['account_mismatch'] ?? 0,
    knowledge: knowledgeRow.c,
    oldest_open_at: oldest.t,
  };
}

export function getOverview(db: DatabaseSync, transcriptsDir?: string): ApiResult {
  const attention = getAttention(db);
  const quota = transcriptsDir ? transcriptQuota(db, transcriptsDir) : null;
  const account = {
    max_concurrency: accountMaxConcurrency(db),
    active_runs: countActiveRuns(db),
    factory2_enabled: isFactory2Enabled(db),
  };
  const factories = db
    .prepare(
      `SELECT f.id, f.label, f.status, f.max_concurrency, f.daily_budget_usd, f.heartbeat_at,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN ('planning','plan_review','running','reviewing','fixing')) AS active_goals,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.factory_id = f.id
                AND date(r.started_at) = date('now')) AS today_cost_usd
         FROM factories f ORDER BY f.id`,
    )
    .all() as Array<Record<string, unknown>>;
  const accounts = db
    .prepare(
      `SELECT id, display_name, email, limit_status, limited_until, login_expires_at,
              (SELECT COUNT(*) FROM runs r WHERE r.claude_account_id = claude_accounts.id
                AND date(r.started_at) = date('now')) AS runs_today
         FROM claude_accounts ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const account of accounts) {
    account['login_expires_in_days'] = daysUntilExpiry(account['login_expires_at'] as string | null);
  }
  const goalCounts = db
    .prepare(`SELECT status, COUNT(*) AS c FROM goals GROUP BY status`)
    .all() as Array<{ status: string; c: number }>;
  const goalsByStatus: Record<string, number> = {};
  for (const row of goalCounts) goalsByStatus[row.status] = row.c;
  const oldestMinutes =
    attention.oldest_open_at === null
      ? null
      : Math.max(
          0,
          Math.floor(
            (Date.now() - Date.parse(`${attention.oldest_open_at}Z`.replace(' ', 'T'))) / 60000,
          ),
        );
  return ok({
    attention,
    oldest_open_minutes: oldestMinutes,
    transcript_quota: quota,
    account,
    factories,
    accounts,
    goals_by_status: goalsByStatus,
  });
}

export interface InboxItem {
  source: string;
  id: number;
  kind: string;
  goal_id: number | null;
  title: string;
  prompt: string;
  created_at: string;
  plan_id: number | null;
  block_id: number | null;
  status: string;
}

export function listInbox(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const kind = query['kind'];
  const limit = Math.min(Math.max(queryInt(query, 'limit', 100), 1), 500);
  const items: InboxItem[] = [];
  if (!kind || kind === 'plan_approval' || kind === 'question' || kind === 'merge_ready' || kind === 'account_mismatch') {
    const rows = db
      .prepare(
        `SELECT hr.id, hr.kind, hr.goal_id, hr.prompt, hr.created_at, hr.plan_id, hr.block_id, hr.status,
                g.title AS goal_title
           FROM human_requests hr LEFT JOIN goals g ON g.id = hr.goal_id
          WHERE hr.status = 'open' ORDER BY hr.created_at ASC`,
      )
      .all() as Array<{
      id: number;
      kind: string;
      goal_id: number | null;
      prompt: string;
      created_at: string;
      plan_id: number | null;
      block_id: number | null;
      status: string;
      goal_title: string | null;
    }>;
    for (const row of rows) {
      if (kind && row.kind !== kind) continue;
      items.push({
        source: 'request',
        id: row.id,
        kind: row.kind,
        goal_id: row.goal_id,
        title: row.goal_title ?? `goal ${row.goal_id ?? ''}`,
        prompt: row.prompt,
        created_at: row.created_at,
        plan_id: row.plan_id,
        block_id: row.block_id,
        status: row.status,
      });
    }
  }
  if (!kind || kind === 'block') {
    const rows = db
      .prepare(
        `SELECT b.id, b.goal_id, b.topic, b.detail, b.created_at, g.title AS goal_title
           FROM blocks b LEFT JOIN goals g ON g.id = b.goal_id
          WHERE b.status = 'open' ORDER BY b.created_at ASC`,
      )
      .all() as Array<{
      id: number;
      goal_id: number;
      topic: string;
      detail: string;
      created_at: string;
      goal_title: string | null;
    }>;
    for (const row of rows) {
      items.push({
        source: 'block',
        id: row.id,
        kind: 'block',
        goal_id: row.goal_id,
        title: row.goal_title ?? `goal ${row.goal_id}`,
        prompt: `${row.topic}: ${row.detail}`,
        created_at: row.created_at,
        plan_id: null,
        block_id: row.id,
        status: 'open',
      });
    }
  }
  if (!kind || kind === 'knowledge') {
    const rows = db
      .prepare(
        `SELECT id, title, body, source_goal_id, created_at FROM knowledge
          WHERE status = 'proposed' ORDER BY created_at ASC`,
      )
      .all() as Array<{
      id: number;
      title: string;
      body: string;
      source_goal_id: number | null;
      created_at: string;
    }>;
    for (const row of rows) {
      items.push({
        source: 'knowledge',
        id: row.id,
        kind: 'knowledge',
        goal_id: row.source_goal_id,
        title: row.title,
        prompt: row.body,
        created_at: row.created_at,
        plan_id: null,
        block_id: null,
        status: 'proposed',
      });
    }
  }
  items.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return ok({ items: items.slice(0, limit), total: items.length });
}

export function listFactories(db: DatabaseSync): ApiResult {
  const enabled = new Set(enabledFactoryIds(db));
  const rows = db
    .prepare(
      `SELECT f.id, f.label, f.status, f.max_concurrency, f.daily_budget_usd, f.heartbeat_at,
              f.expected_account_id,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN ('planning','plan_review','running','reviewing','fixing')) AS active_goals,
              (SELECT COUNT(*) FROM runs r WHERE r.factory_id = f.id AND r.ended_at IS NULL) AS active_runs,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.factory_id = f.id
                AND date(r.started_at) = date('now')) AS today_cost_usd
         FROM factories f ORDER BY f.id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) row['enabled'] = enabled.has(String(row['id']));
  return ok({ factories: rows });
}

export function patchFactory(
  db: DatabaseSync,
  factoryId: string,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM factories WHERE id = ?`).get(factoryId);
  if (!exists) return fail(404, 'factory not found');
  const label = reqString(record, 'label');
  const status = reqString(record, 'status');
  const maxConcurrency = optInt(record, 'max_concurrency');
  const budget = optNumber(record, 'daily_budget_usd');
  const validStatus = ['idle', 'running', 'paused', 'limited', 'offline'];
  if (status !== null && !validStatus.includes(status)) return fail(400, 'invalid status');
  if (label !== null) db.prepare(`UPDATE factories SET label = ? WHERE id = ?`).run(label, factoryId);
  if (status !== null) {
    db.prepare(`UPDATE factories SET status = ? WHERE id = ?`).run(status, factoryId);
  }
  if (maxConcurrency !== null) {
    db.prepare(`UPDATE factories SET max_concurrency = ? WHERE id = ?`).run(maxConcurrency, factoryId);
  }
  if (budget !== null) {
    db.prepare(`UPDATE factories SET daily_budget_usd = ? WHERE id = ?`).run(budget, factoryId);
  }
  db.prepare(`UPDATE factories SET updated_at = datetime('now') WHERE id = ?`).run(factoryId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'factory_update',
    message: `factory ${factoryId} updated`,
  });
  return ok({ factory_id: factoryId });
}

export function factoryControl(
  db: DatabaseSync,
  factoryId: string,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const action = reqString(record, 'action');
  const valid = ['pause', 'resume', 'stop'];
  if (!action || !valid.includes(action)) return fail(400, 'action must be pause, resume or stop');
  const exists = db.prepare(`SELECT id FROM factories WHERE id = ?`).get(factoryId);
  if (!exists) return fail(404, 'factory not found');
  const row = db
    .prepare(
      `INSERT INTO controls (factory_id, action, payload, requested_by) VALUES (?, ?, ?, ?)`,
    )
    .run(factoryId, action === 'stop' ? 'cancel' : action, null, operatorId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'factory_control',
    message: `factory ${factoryId} control ${action}`,
  });
  return ok({ control_id: Number(row.lastInsertRowid) }, 201);
}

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
    where.push('g.status = ?');
    params.push(status);
  }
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
              (SELECT COUNT(*) FROM runs WHERE goal_id = g.id) AS run_count
         FROM goals g JOIN repos r ON r.id = g.repo_id
        ${clause}
        ORDER BY g.priority DESC, g.id DESC`,
    )
    .all(...params);
  return ok({ goals: rows });
}

export function createGoal(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const title = reqString(record, 'title');
  const goalBody = reqString(record, 'body');
  const repoId = optInt(record, 'repo_id');
  if (!title) return fail(400, 'title is required');
  if (!goalBody) return fail(400, 'body is required');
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
  const row = db
    .prepare(
      `INSERT INTO goals (factory_id, repo_id, title, body, priority, budget_usd, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(factoryId, repoId, title, goalBody, priority, budget, operatorId);
  const goalId = Number(row.lastInsertRowid);
  const goal = getGoal(db, goalId);
  if (goal) setGoalStatus(db, goal, 'start');
  humanEvent(db, operatorId, {
    goalId,
    kind: 'goal_register',
    message: `goal ${goalId} registered: ${title}`,
  });
  return ok({ goal_id: goalId, status: 'queued' }, 201);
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
  const plans = db
    .prepare(
      `SELECT id, version, summary, status, decided_by, decided_note, created_at, decided_at
         FROM plans WHERE goal_id = ? ORDER BY version DESC`,
    )
    .all(goalId);
  const tasks = db
    .prepare(
      `SELECT id, plan_id, key, kind, title, status, attempts, branch, worktree_path, started_at, finished_at
         FROM tasks WHERE goal_id = ? ORDER BY id`,
    )
    .all(goalId);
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
  const cost = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost_usd, COUNT(*) AS runs FROM runs WHERE goal_id = ?`,
    )
    .get(goalId) as { cost_usd: number; runs: number };
  return ok({
    goal,
    plans,
    tasks,
    decisions,
    blocks,
    artifacts,
    requests,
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
  if (priority !== null) {
    db.prepare(`UPDATE goals SET priority = ? WHERE id = ?`).run(priority, goalId);
  }
  if (budget !== null) {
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

export function getPlan(db: DatabaseSync, planId: number): ApiResult {
  const plan = db
    .prepare(
      `SELECT p.id, p.goal_id, p.version, p.summary, p.body, p.run_id, p.status,
              p.decided_by, p.decided_note, p.created_at, p.decided_at,
              g.title AS goal_title, g.status AS goal_status
         FROM plans p JOIN goals g ON g.id = p.goal_id WHERE p.id = ?`,
    )
    .get(planId) as Record<string, unknown> | undefined;
  if (!plan) return fail(404, 'plan not found');
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(plan['body'] as string);
  } catch {
    parsed = null;
  }
  const tasks = db
    .prepare(`SELECT id, key, kind, title, status FROM tasks WHERE plan_id = ? ORDER BY id`)
    .all(planId);
  const validation =
    plan['status'] === 'proposed'
      ? validatePlanSubmission(parsed as PlanSubmissionDraft)
      : [];
  return ok({ plan: { ...plan, parsed }, tasks, validation });
}

export function listRequests(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const status = query['status'] ?? 'open';
  const rows = db
    .prepare(
      `SELECT hr.id, hr.goal_id, hr.kind, hr.prompt, hr.options, hr.plan_id, hr.block_id,
              hr.status, hr.answer, hr.answered_by, hr.created_at, hr.answered_at,
              g.title AS goal_title
         FROM human_requests hr LEFT JOIN goals g ON g.id = hr.goal_id
        WHERE hr.status = ? ORDER BY hr.created_at ASC`,
    )
    .all(status);
  return ok({ requests: rows });
}

export function answerRequest(
  db: DatabaseSync,
  requestId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const answer = reqString(record, 'answer');
  if (!answer) return fail(400, 'answer is required');
  const row = db
    .prepare(`SELECT id, goal_id, kind, status FROM human_requests WHERE id = ?`)
    .get(requestId) as
    | { id: number; goal_id: number; kind: string; status: string }
    | undefined;
  if (!row) return fail(404, 'request not found');
  if (row.status !== 'open') return fail(400, 'request already answered');
  if (row.kind === 'plan_approval') {
    return fail(400, 'plan_approval needs plan approve or reject');
  }
  db.prepare(
    `UPDATE human_requests SET status = 'answered', answer = ?, answered_by = ?, answered_at = datetime('now') WHERE id = ?`,
  ).run(answer, operatorId, requestId);
  if (row.kind === 'merge_ready') {
    const goal = getGoal(db, row.goal_id);
    if (goal && goal.status === 'ready_to_merge') {
      setGoalStatus(db, goal, 'merged');
    }
  }
  humanEvent(db, operatorId, {
    goalId: row.goal_id,
    kind: 'request_answer',
    message: `request ${requestId} answered: ${answer}`,
  });
  return ok({ request_id: requestId });
}

export function approvePlanRoute(
  db: DatabaseSync,
  planId: number,
  operatorId: number,
): ApiResult {
  const result = approvePlan(db, planId, operatorId);
  if (!result.ok) return fail(400, result.reason ?? 'approve failed');
  return ok({ plan_id: planId, status: 'approved' });
}

export function rejectPlanRoute(
  db: DatabaseSync,
  planId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  const note = record ? reqString(record, 'note') : null;
  const result = rejectPlan(db, planId, operatorId, note);
  if (!result.ok) return fail(400, result.reason ?? 'reject failed');
  return ok({ plan_id: planId, status: 'rejected' });
}

export function resolveBlock(
  db: DatabaseSync,
  blockId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const answer = reqString(record, 'answer');
  if (!answer) return fail(400, 'answer is required');
  const row = db
    .prepare(`SELECT id, goal_id, status FROM blocks WHERE id = ?`)
    .get(blockId) as { id: number; goal_id: number; status: string } | undefined;
  if (!row) return fail(404, 'block not found');
  if (row.status !== 'open') return fail(400, 'block already resolved');
  db.prepare(
    `UPDATE blocks SET status = 'resolved', resolved_by = 'human', resolved_at = datetime('now') WHERE id = ?`,
  ).run(blockId);
  humanEvent(db, operatorId, {
    goalId: row.goal_id,
    kind: 'block_resolve',
    message: `block ${blockId} resolved: ${answer}`,
  });
  return ok({ block_id: blockId });
}

export function getRun(db: DatabaseSync, runId: number): ApiResult {
  const row = db
    .prepare(
      `SELECT r.id, r.session_id, r.goal_id, g.title AS goal_title, r.task_id, r.role,
              r.factory_id, r.claude_account_id, a.display_name AS account_name,
              r.trigger, r.model, r.sdk_version, r.result_subtype, r.result_is_error,
              r.terminal_reason, r.cost_usd, r.cost_source, r.input_tokens, r.output_tokens,
              r.cache_read_tokens, r.cache_write_tokens, r.thinking_tokens, r.num_turns,
              r.started_at, r.ended_at, r.transcript_state, r.message_count, r.redaction_count,
              r.account_verified,
              (SELECT COUNT(*) FROM run_messages WHERE run_id = r.id) AS stored_messages
         FROM runs r JOIN goals g ON g.id = r.goal_id
         LEFT JOIN claude_accounts a ON a.id = r.claude_account_id
        WHERE r.id = ?`,
    )
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return fail(404, 'run not found');
  return ok({ run: row });
}

export function listRunMessages(
  db: DatabaseSync,
  runId: number,
  query: Record<string, string | undefined>,
  transcriptsDir?: string,
): ApiResult {
  const run = db.prepare(`SELECT id, transcript_state FROM runs WHERE id = ?`).get(runId) as
    | { id: number; transcript_state: string }
    | undefined;
  if (!run) return fail(404, 'run not found');
  const after = queryInt(query, 'after', -1);
  const limit = Math.min(Math.max(queryInt(query, 'limit', 200), 1), 500);
  if (run.transcript_state === 'archived') {
    if (!transcriptsDir) {
      return ok({ run_id: runId, transcript_state: 'archived', messages: [], archived: true });
    }
    const archived = readArchivedRun(db, runId, transcriptsDir);
    if (!archived.ok || !archived.messages) {
      return fail(410, `archived transcript unavailable: ${archived.reason ?? 'unknown'}`);
    }
    const messages = archived.messages
      .filter((m) => m.seq > after)
      .slice(0, limit)
      .map((m) => ({
        seq: m.seq,
        type: m.type,
        subtype: m.subtype,
        tool_name: m.tool_name,
        tool_use_id: m.tool_use_id,
        is_error: m.is_error,
        body: typeof m.body === 'string' ? m.body : JSON.stringify(m.body),
      }));
    return ok({
      run_id: runId,
      transcript_state: 'archived',
      messages,
      archived: true,
      sha256: archived.sha256,
      verified: true,
    });
  }
  const rows = db
    .prepare(
      `SELECT seq, ts, type, subtype, tool_name, tool_use_id, is_error, bytes_raw,
              redactions, redaction_kinds, preview, body
         FROM run_messages WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(runId, after, limit);
  return ok({ run_id: runId, transcript_state: run.transcript_state, messages: rows });
}

export function listAccounts(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, account_key, display_name, email, org_name, auth_method, subscription_type,
              plan_tier, login_expires_at, limit_status, limited_until, rate_limit_type,
              rate_limit_seen_at, first_seen_at, last_seen_at,
              (SELECT COUNT(*) FROM runs WHERE claude_account_id = claude_accounts.id) AS runs,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE claude_account_id = claude_accounts.id) AS cost_usd
         FROM claude_accounts ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    row['login_expires_in_days'] = daysUntilExpiry(row['login_expires_at'] as string | null);
  }
  return ok({ accounts: rows });
}

export function accountUsage(
  db: DatabaseSync,
  accountId: number,
  query: Record<string, string | undefined>,
): ApiResult {
  const exists = db.prepare(`SELECT id FROM claude_accounts WHERE id = ?`).get(accountId);
  if (!exists) return fail(404, 'account not found');
  const from = query['from'];
  const to = query['to'];
  const group = query['group'] ?? 'day';
  const where: string[] = ['claude_account_id = ?'];
  const params: SQLInputValue[] = [accountId];
  if (from) {
    where.push(`day >= date(?)`);
    params.push(from);
  }
  if (to) {
    where.push(`day <= date(?)`);
    params.push(to);
  }
  const clause = `WHERE ${where.join(' AND ')}`;
  if (group === 'factory') {
    const rows = db
      .prepare(
        `SELECT factory_id, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd,
                SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
           FROM v_account_usage ${clause} GROUP BY factory_id ORDER BY factory_id`,
      )
      .all(...params);
    return ok({ usage: rows, group });
  }
  if (group === 'role') {
    const rows = db
      .prepare(
        `SELECT role, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd,
                SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
           FROM v_account_usage ${clause} GROUP BY role ORDER BY role`,
      )
      .all(...params);
    return ok({ usage: rows, group });
  }
  const rows = db
    .prepare(
      `SELECT day, factory_id, role, runs, cost_usd, runs_cost_unknown, input_tokens, output_tokens
         FROM v_account_usage ${clause} ORDER BY day, factory_id, role`,
    )
    .all(...params);
  return ok({ usage: rows, group: 'day' });
}

export function accountRuns(
  db: DatabaseSync,
  accountId: number,
  query: Record<string, string | undefined>,
): ApiResult {
  const exists = db.prepare(`SELECT id FROM claude_accounts WHERE id = ?`).get(accountId);
  if (!exists) return fail(404, 'account not found');
  const from = query['from'];
  const to = query['to'];
  const where: string[] = ['claude_account_id = ?'];
  const params: SQLInputValue[] = [accountId];
  if (from) {
    where.push(`date(started_at) >= date(?)`);
    params.push(from);
  }
  if (to) {
    where.push(`date(started_at) <= date(?)`);
    params.push(to);
  }
  const rows = db
    .prepare(
      `SELECT id, goal_id, role, factory_id, cost_usd, cost_source, input_tokens,
              output_tokens, started_at, ended_at, transcript_state
         FROM runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT 200`,
    )
    .all(...params);
  return ok({ runs: rows });
}

export function listEvents(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const filters: Array<[string, string]> = [
    ['actor_type', 'actor_type'],
    ['operator', 'operator_id'],
    ['account', 'claude_account_id'],
    ['factory', 'factory_id'],
    ['goal', 'goal_id'],
    ['kind', 'kind'],
  ];
  for (const [param, column] of filters) {
    const value = query[param];
    if (value !== undefined) {
      where.push(`${column} = ?`);
      params.push(value);
    }
  }
  const after = queryInt(query, 'after', 0);
  if (after > 0) {
    where.push('id > ?');
    params.push(after);
  }
  const limit = Math.min(Math.max(queryInt(query, 'limit', 100), 1), 500);
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, ts, actor_type, operator_id, run_id, claude_account_id, factory_id,
              goal_id, task_id, kind, message, data
         FROM events ${clause} ORDER BY id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return ok({ events: rows });
}

export function listRules(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, scope, repo_id, topic_pattern, answer, enabled, created_by, created_at, updated_by, updated_at
         FROM rules ORDER BY id`,
    )
    .all();
  return ok({ rules: rows });
}

export function createRule(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const topic = reqString(record, 'topic_pattern');
  const answer = reqString(record, 'answer');
  if (!topic) return fail(400, 'topic_pattern is required');
  if (!answer) return fail(400, 'answer is required');
  const scope = reqString(record, 'scope') ?? 'global';
  if (scope !== 'global' && scope !== 'repo') return fail(400, 'scope must be global or repo');
  const repoId = optInt(record, 'repo_id');
  const row = db
    .prepare(
      `INSERT INTO rules (scope, repo_id, topic_pattern, answer, created_by) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(scope, repoId, topic, answer, operatorId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'rule_create',
    message: `rule ${Number(row.lastInsertRowid)} created: ${topic}`,
  });
  return ok({ rule_id: Number(row.lastInsertRowid) }, 201);
}

export function patchRule(
  db: DatabaseSync,
  ruleId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM rules WHERE id = ?`).get(ruleId);
  if (!exists) return fail(404, 'rule not found');
  const enabled = record['enabled'];
  const answer = reqString(record, 'answer');
  const topic = reqString(record, 'topic_pattern');
  if (typeof enabled === 'boolean') {
    db.prepare(`UPDATE rules SET enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, ruleId);
  }
  if (answer !== null) {
    db.prepare(`UPDATE rules SET answer = ? WHERE id = ?`).run(answer, ruleId);
  }
  if (topic !== null) {
    db.prepare(`UPDATE rules SET topic_pattern = ? WHERE id = ?`).run(topic, ruleId);
  }
  db.prepare(`UPDATE rules SET updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(
    operatorId,
    ruleId,
  );
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'rule_update',
    message: `rule ${ruleId} updated`,
  });
  return ok({ rule_id: ruleId });
}

export function listKnowledge(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, scope, repo_id, title, body, tags, status, source_goal_id, created_at, approved_at, retired_at
         FROM knowledge ORDER BY created_at DESC`,
    )
    .all();
  return ok({ knowledge: rows });
}

export function createKnowledge(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const title = reqString(record, 'title');
  const knowledgeBody = reqString(record, 'body');
  if (!title) return fail(400, 'title is required');
  if (!knowledgeBody) return fail(400, 'body is required');
  const scope = reqString(record, 'scope') ?? 'global';
  if (scope !== 'global' && scope !== 'repo') return fail(400, 'scope must be global or repo');
  const repoId = optInt(record, 'repo_id');
  const goalId = optInt(record, 'source_goal_id');
  const row = db
    .prepare(
      `INSERT INTO knowledge (scope, repo_id, title, body, proposed_by, source_goal_id) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(scope, repoId, title, knowledgeBody, operatorId, goalId);
  return ok({ knowledge_id: Number(row.lastInsertRowid) }, 201);
}

export function knowledgeAction(
  db: DatabaseSync,
  knowledgeId: number,
  action: string,
  operatorId: number,
): ApiResult {
  const row = db
    .prepare(`SELECT id, status FROM knowledge WHERE id = ?`)
    .get(knowledgeId) as { id: number; status: string } | undefined;
  if (!row) return fail(404, 'knowledge not found');
  if (action === 'approve') {
    if (row.status !== 'proposed') return fail(400, 'only proposed knowledge can be approved');
    db.prepare(
      `UPDATE knowledge SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE id = ?`,
    ).run(operatorId, knowledgeId);
  } else if (action === 'retire') {
    if (row.status === 'retired') return fail(400, 'already retired');
    db.prepare(
      `UPDATE knowledge SET status = 'retired', retired_at = datetime('now') WHERE id = ?`,
    ).run(knowledgeId);
  } else {
    return fail(400, 'action must be approve or retire');
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'knowledge_update',
    message: `knowledge ${knowledgeId} ${action}`,
  });
  return ok({ knowledge_id: knowledgeId, status: action === 'approve' ? 'approved' : 'retired' });
}

export function listRepos(db: DatabaseSync): ApiResult {
  const rows = db.prepare(`SELECT id, name, default_branch, owner_factory_id, enabled FROM repos ORDER BY id`).all();
  return ok({ repos: rows });
}

export function createRepo(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const name = reqString(record, 'name');
  if (!name) return fail(400, 'name is required');
  const branch = reqString(record, 'default_branch') ?? 'main';
  const factoryId = reqString(record, 'owner_factory_id');
  try {
    const row = db
      .prepare(`INSERT INTO repos (name, default_branch, owner_factory_id) VALUES (?, ?, ?)`)
      .run(name, branch, factoryId);
    humanEvent(db, operatorId, {
      goalId: null,
      kind: 'repo_create',
      message: `repo ${name} created`,
    });
    return ok({ repo_id: Number(row.lastInsertRowid) }, 201);
  } catch {
    return fail(400, 'repo name already exists');
  }
}

export function patchRepo(
  db: DatabaseSync,
  repoId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM repos WHERE id = ?`).get(repoId);
  if (!exists) return fail(404, 'repo not found');
  const enabled = record['enabled'];
  const factoryId = reqString(record, 'owner_factory_id');
  if (typeof enabled === 'boolean') {
    db.prepare(`UPDATE repos SET enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, repoId);
  }
  if (factoryId !== null) {
    db.prepare(`UPDATE repos SET owner_factory_id = ? WHERE id = ?`).run(factoryId, repoId);
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'repo_update',
    message: `repo ${repoId} updated`,
  });
  return ok({ repo_id: repoId });
}

export function listOperators(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, display_name, login, role, created_at, disabled_at, token_set_at FROM operators ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const setAt = row['token_set_at'] as string | null;
    if (!setAt) {
      row['token_expires_in_days'] = null;
      continue;
    }
    const text = setAt.includes('T') ? setAt : `${setAt.replace(' ', 'T')}Z`;
    const setMs = Date.parse(text);
    row['token_expires_in_days'] = Number.isNaN(setMs)
      ? null
      : daysUntilExpiry(new Date(setMs + OPERATOR_TOKEN_VALID_DAYS * 86400000).toISOString());
  }
  return ok({ operators: rows });
}

export function rotateOperatorToken(
  db: DatabaseSync,
  targetId: number,
  operatorId: number,
): ApiResult {
  const exists = db.prepare(`SELECT id, login FROM operators WHERE id = ?`).get(targetId) as
    | { id: number; login: string }
    | undefined;
  if (!exists) return fail(404, 'operator not found');
  const token = newOperatorToken();
  setOperatorToken(db, targetId, token);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'operator_token_rotate',
    message: `operator ${exists.login} token rotated`,
  });
  return ok({ operator_id: targetId, token });
}

export function createOperator(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const login = reqString(record, 'login');
  const displayName = reqString(record, 'display_name');
  if (!login) return fail(400, 'login is required');
  if (!displayName) return fail(400, 'display_name is required');
  const role = reqString(record, 'role') ?? 'viewer';
  if (role !== 'owner' && role !== 'viewer') return fail(400, 'role must be owner or viewer');
  try {
    const row = db
      .prepare(`INSERT INTO operators (display_name, login, role) VALUES (?, ?, ?)`)
      .run(displayName, login, role);
    humanEvent(db, operatorId, {
      goalId: null,
      kind: 'operator_create',
      message: `operator ${login} created`,
    });
    return ok({ operator_id: Number(row.lastInsertRowid) }, 201);
  } catch {
    return fail(400, 'login already exists');
  }
}

export function patchOperator(
  db: DatabaseSync,
  targetId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM operators WHERE id = ?`).get(targetId);
  if (!exists) return fail(404, 'operator not found');
  const role = reqString(record, 'role');
  const displayName = reqString(record, 'display_name');
  const disable = record['disabled'];
  if (role !== null) {
    if (role !== 'owner' && role !== 'viewer') return fail(400, 'role must be owner or viewer');
    db.prepare(`UPDATE operators SET role = ? WHERE id = ?`).run(role, targetId);
  }
  if (displayName !== null) {
    db.prepare(`UPDATE operators SET display_name = ? WHERE id = ?`).run(displayName, targetId);
  }
  if (disable === true) {
    db.prepare(`UPDATE operators SET disabled_at = datetime('now') WHERE id = ?`).run(targetId);
  } else if (disable === false) {
    db.prepare(`UPDATE operators SET disabled_at = NULL WHERE id = ?`).run(targetId);
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'operator_update',
    message: `operator ${targetId} updated`,
  });
  return ok({ operator_id: targetId });
}

export function getSettings(db: DatabaseSync): ApiResult {
  const rows = db.prepare(`SELECT key, value, updated_by, updated_at FROM settings ORDER BY key`).all();
  const settings: Record<string, string> = {};
  for (const row of rows as Array<{ key: string; value: string }>) {
    settings[row.key] = row.value;
  }
  return ok({ settings });
}

export function patchSettings(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const settings = asRecord(record['settings']);
  if (!settings) return fail(400, 'settings object is required');
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value !== 'string') return fail(400, `setting ${key} must be a string`);
    db.prepare(
      `INSERT INTO settings (key, value, updated_by) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')`,
    ).run(key, value, operatorId);
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'settings_update',
    message: `settings updated: ${Object.keys(settings).join(', ')}`,
  });
  return ok({ settings });
}

export const KANBAN_ACTIVE_STATUSES: readonly string[] = [
  'queued',
  'planning',
  'plan_review',
  'running',
  'reviewing',
  'fixing',
  'waiting_human',
  'ready_to_merge',
];

export const KANBAN_STOPPED_STATUSES: readonly string[] = ['paused', 'limited', 'failed', 'cancelled'];

export function getKanban(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT g.id, g.title, g.status, g.factory_id, r.name AS repo_name, g.priority, g.created_at,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE goal_id = g.id) AS cost_usd
         FROM goals g JOIN repos r ON r.id = g.repo_id
        ORDER BY g.priority DESC, g.id DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  const columns: Array<{ status: string; label: string; goals: Array<Record<string, unknown>> }> = [];
  for (const status of [...KANBAN_ACTIVE_STATUSES, 'done']) {
    columns.push({ status, label: status, goals: rows.filter((g) => g['status'] === status) });
  }
  columns.push({
    status: 'stopped',
    label: 'stopped',
    goals: rows.filter((g) => KANBAN_STOPPED_STATUSES.includes(g['status'] as string)),
  });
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

export function patchPlan(
  db: DatabaseSync,
  planId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const plan = db
    .prepare(`SELECT id, goal_id, body, status FROM plans WHERE id = ?`)
    .get(planId) as { id: number; goal_id: number; body: string; status: string } | undefined;
  if (!plan) return fail(404, 'plan not found');
  if (plan.status !== 'proposed') return fail(400, 'only a proposed plan can be edited');
  let draft: PlanSubmissionDraft;
  try {
    draft = JSON.parse(plan.body) as PlanSubmissionDraft;
  } catch {
    return fail(400, 'plan body is not valid JSON');
  }
  const summary = reqString(record, 'summary');
  if (summary !== null) draft.summary = summary;
  const taskEdits = record['tasks'];
  if (taskEdits !== undefined) {
    if (!Array.isArray(taskEdits)) return fail(400, 'tasks must be an array');
    for (const edit of taskEdits as Array<Record<string, unknown>>) {
      const key = typeof edit['key'] === 'string' ? (edit['key'] as string) : null;
      if (!key) return fail(400, 'task edit needs a key');
      const task = (draft.tasks ?? []).find((t) => t.key === key);
      if (!task) return fail(400, `task not found: ${key}`);
      if (typeof edit['title'] === 'string' && (edit['title'] as string).trim()) {
        task.title = (edit['title'] as string).trim();
      }
      const contract = asRecord(edit['contract']);
      if (contract) {
        task.contract = { ...(task.contract ?? {}), ...contract };
      }
    }
  }
  const decisionEdits = record['decisions'];
  if (decisionEdits !== undefined) {
    if (!Array.isArray(decisionEdits)) return fail(400, 'decisions must be an array');
    for (const edit of decisionEdits as Array<Record<string, unknown>>) {
      const topic = typeof edit['topic'] === 'string' ? (edit['topic'] as string) : null;
      if (!topic) return fail(400, 'decision edit needs a topic');
      const decision = (draft.decisions ?? []).find((d) => d.topic === topic);
      if (!decision) return fail(400, `decision not found: ${topic}`);
      if (typeof edit['choice'] === 'string' && (edit['choice'] as string).trim()) {
        decision.choice = (edit['choice'] as string).trim();
      }
      if (typeof edit['rationale'] === 'string') {
        decision.rationale = edit['rationale'] as string;
      }
    }
  }
  const errors = validatePlanSubmission(draft);
  if (errors.length) return fail(400, errors.join('; '));
  db.prepare(`UPDATE plans SET body = ? WHERE id = ?`).run(JSON.stringify(draft), planId);
  humanEvent(db, operatorId, {
    goalId: plan.goal_id,
    kind: 'plan_edit',
    message: `plan ${planId} edited before approval`,
  });
  return ok({ plan_id: planId, validation: [] });
}

export function overrideDecision(
  db: DatabaseSync,
  decisionId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const verdict = reqString(record, 'verdict');
  if (verdict !== 'accepted' && verdict !== 'rejected') {
    return fail(400, 'verdict must be accepted or rejected');
  }
  const note = reqString(record, 'note');
  const row = db
    .prepare(`SELECT id, goal_id, topic, source, status FROM decisions WHERE id = ?`)
    .get(decisionId) as
    | { id: number; goal_id: number; topic: string; source: string; status: string }
    | undefined;
  if (!row) return fail(404, 'decision not found');
  if (row.source !== 'assumption' || row.status !== 'pending_review') {
    return fail(400, 'only a pending_review assumption can be overridden');
  }
  const status = verdict === 'accepted' ? 'active' : 'rejected';
  db.prepare(
    `UPDATE decisions SET status = ?, reviewed_at = datetime('now'), review_note = ?, operator_id = ?
      WHERE id = ?`,
  ).run(status, note, operatorId, decisionId);
  if (verdict === 'rejected') {
    const source = db
      .prepare(
        `SELECT contract FROM tasks WHERE goal_id = ? AND kind = 'implement' ORDER BY id LIMIT 1`,
      )
      .get(row.goal_id) as { contract: string } | undefined;
    const key = `fix-${decisionId}`;
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
       VALUES (?, COALESCE((SELECT MAX(plan_id) FROM tasks WHERE goal_id = ?), (SELECT MAX(id) FROM plans WHERE goal_id = ?)), ?, 'fix', ?, ?, '[]', 'todo')`,
    ).run(row.goal_id, row.goal_id, row.goal_id, key, `Fix assumption ${decisionId}`, source?.contract ?? '{}');
  }
  humanEvent(db, operatorId, {
    goalId: row.goal_id,
    kind: 'decision_override',
    message: `assumption ${decisionId} (${row.topic}) ${verdict}`,
  });
  return ok({ decision_id: decisionId, status });
}

export function batchInbox(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const items = record['items'];
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return fail(400, 'items must be an array of 1 to 50 entries');
  }
  const results: Array<{ source: string; id: number; ok: boolean; error?: string }> = [];
  for (const raw of items as Array<Record<string, unknown>>) {
    const source = typeof raw['source'] === 'string' ? (raw['source'] as string) : '';
    const id = typeof raw['id'] === 'number' ? (raw['id'] as number) : -1;
    const action = typeof raw['action'] === 'string' ? (raw['action'] as string) : '';
    let result: ApiResult;
    if (source === 'request' && action === 'answer') {
      result = answerRequest(db, id, { answer: raw['answer'] }, operatorId);
    } else if (source === 'block' && action === 'resolve') {
      result = resolveBlock(db, id, { answer: raw['answer'] }, operatorId);
    } else if (source === 'knowledge' && (action === 'approve' || action === 'retire')) {
      result = knowledgeAction(db, id, action, operatorId);
    } else {
      results.push({ source, id, ok: false, error: 'unknown batch action' });
      continue;
    }
    const bodyRecord = asRecord(result.body);
    results.push({
      source,
      id,
      ok: result.status < 400,
      error: result.status < 400 ? undefined : String(bodyRecord?.['error'] ?? 'failed'),
    });
  }
  return ok({ results });
}

export function getUsage(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const account = query['account'];
  const from = query['from'];
  const to = query['to'];
  if (account) {
    where.push('claude_account_id = ?');
    params.push(Number(account));
  }
  if (from) {
    where.push('day >= date(?)');
    params.push(from);
  }
  if (to) {
    where.push('day <= date(?)');
    params.push(to);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const daily = db
    .prepare(
      `SELECT day, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd,
              SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
         FROM v_account_usage ${clause} GROUP BY day ORDER BY day`,
    )
    .all(...params);
  const byFactory = db
    .prepare(
      `SELECT factory_id, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd
         FROM v_account_usage ${clause} GROUP BY factory_id ORDER BY factory_id`,
    )
    .all(...params);
  const byRole = db
    .prepare(
      `SELECT role, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd
         FROM v_account_usage ${clause} GROUP BY role ORDER BY role`,
    )
    .all(...params);
  const accounts = db
    .prepare(
      `SELECT id, display_name, email, limit_status, limited_until, rate_limit_type,
              rate_limit_utilization, rate_limit_seen_at FROM claude_accounts ORDER BY id`,
    )
    .all();
  const limitEvents = db
    .prepare(
      `SELECT id, ts, actor_type, claude_account_id, factory_id, goal_id, kind, message
         FROM events WHERE kind LIKE 'limit%' ORDER BY id DESC LIMIT 100`,
    )
    .all();
  const budgets = db
    .prepare(
      `SELECT f.id, f.label, f.daily_budget_usd,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.factory_id = f.id
                AND date(r.started_at) = date('now')) AS today_cost_usd,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN ('planning','plan_review','running','reviewing','fixing')) AS active_goals
         FROM factories f ORDER BY f.id`,
    )
    .all();
  return ok({ daily, by_factory: byFactory, by_role: byRole, accounts, limit_events: limitEvents, budgets });
}

export function getOps(
  db: DatabaseSync,
  dirs: { dbPath?: string; transcriptsDir?: string; backupsDir?: string },
): ApiResult {
  return ok(hostStatus(db, dirs));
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

export function patchKnowledge(
  db: DatabaseSync,
  knowledgeId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const row = db
    .prepare(`SELECT id, status FROM knowledge WHERE id = ?`)
    .get(knowledgeId) as { id: number; status: string } | undefined;
  if (!row) return fail(404, 'knowledge not found');
  if (row.status !== 'proposed') return fail(400, 'only proposed knowledge can be edited');
  const title = reqString(record, 'title');
  const knowledgeBody = reqString(record, 'body');
  const tags = reqString(record, 'tags');
  db.prepare(
    `UPDATE knowledge SET title = COALESCE(?, title), body = COALESCE(?, body), tags = COALESCE(?, tags) WHERE id = ?`,
  ).run(title, knowledgeBody, tags, knowledgeId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'knowledge_edit',
    message: `knowledge ${knowledgeId} edited`,
  });
  return ok({ knowledge_id: knowledgeId });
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
