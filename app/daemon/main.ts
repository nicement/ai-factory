import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, getSchemaVersion } from '../shared/db.ts';
import { transition } from './machine.ts';
import type { GoalStatus, TaskStatus, SessionRole, RunTrigger } from '../shared/types.ts';
import { dispatch } from './dispatcher.ts';
import type { FactoryLoad } from './dispatcher.ts';
import {
  drainQuery,
  insertRun,
  finishRun,
  prevSessionCumUsd,
  computeRunCost,
  checkRunAccount,
} from './sessions.ts';
import type { SdkQueryFactory, ResultLike } from './sessions.ts';
import {
  validatePlanSubmission,
  normalizePlanTasks,
  validateBranchForPush,
  checkOnePrPerGoal,
  validateReviewSubmission,
} from './tools.ts';
import type { PlanSubmissionDraft } from './tools.ts';
import { branchName, worktreePath, buildFetchCommand, buildWorktreeAddCommand, buildPushCommand, buildPrCreateCommand } from './git.ts';
import { detectLimitSignal, canStartRun } from './limits.ts';
import { storeRunMessage, markRunHot } from './run_messages.ts';

export const LATEST_SCHEMA_VERSION = 1;
export const CURRENT_SDK_VERSION = '0.3.337';
export const LOOP_NOT_CONFIGURED = 'not_configured';

export interface DaemonOptions {
  dbPath?: string;
}

export function resolveDbPath(
  options: DaemonOptions,
  env: Record<string, string | undefined> = process.env,
): string {
  return options.dbPath ?? env['FACTORY_DB_PATH'] ?? 'data/factory.db';
}

export function ensureUserEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (env['USER']) return env;
  return { ...env, USER: os.userInfo().username };
}

export function checkSchemaVersion(
  db: DatabaseSync,
  expected: number = LATEST_SCHEMA_VERSION,
): { ok: boolean; version: number } {
  const version = getSchemaVersion(db);
  return { ok: version === expected, version };
}

export interface LoopDeps {
  sdk: SdkQueryFactory;
  repoRoot: string;
  workRoot: string;
  expectedAccount: { email: string; orgName: string; claudeAccountId: number };
  approvePlan?: (goalId: number, planId: number) => boolean;
  executeGit?: (argv: string[]) => void;
  verify?: (cmd: string, cwd: string) => boolean;
}

export interface LoopSummary {
  dispatched: number;
  skipped: number;
  advanced: number;
  readyToMerge: number;
  waitingHuman: number;
  limited: number;
  failed: number;
}

export interface GoalRow {
  id: number;
  factory_id: string | null;
  repo_id: number;
  title: string;
  body: string;
  priority: number;
  status: GoalStatus;
  budget_usd: number | null;
  fix_rounds: number;
  created_by: number;
}

export function defaultExecuteGit(argv: string[]): void {
  execFileSync(argv[0], argv.slice(1), { stdio: 'pipe' });
}

export function defaultVerify(cmd: string, cwd: string): boolean {
  try {
    execFileSync('sh', ['-c', cmd], { cwd, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export function insertEvent(
  db: DatabaseSync,
  input: {
    actorType: 'agent' | 'daemon' | 'human';
    operatorId?: number | null;
    runId?: number | null;
    claudeAccountId?: number | null;
    factoryId?: string | null;
    goalId?: number | null;
    taskId?: number | null;
    kind: string;
    message: string;
    data?: unknown;
  },
): number {
  const row = db
    .prepare(
      `INSERT INTO events (actor_type, operator_id, run_id, claude_account_id, factory_id, goal_id, task_id, kind, message, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.actorType,
      input.operatorId ?? null,
      input.runId ?? null,
      input.claudeAccountId ?? null,
      input.factoryId ?? null,
      input.goalId ?? null,
      input.taskId ?? null,
      input.kind,
      input.message,
      input.data === undefined ? null : JSON.stringify(input.data),
    );
  return Number(row.lastInsertRowid);
}

export function getGoal(db: DatabaseSync, goalId: number): GoalRow | null {
  const row = db
    .prepare(
      `SELECT id, factory_id, repo_id, title, body, priority, status, budget_usd, fix_rounds, created_by
       FROM goals WHERE id = ?`,
    )
    .get(goalId) as GoalRow | undefined;
  return row ?? null;
}

export function setGoalStatus(
  db: DatabaseSync,
  goal: GoalRow,
  event: Parameters<typeof transition>[1],
  opts: { fixRounds?: number; resumeTo?: GoalStatus } = {},
): { ok: boolean; to: GoalStatus } {
  const result = transition(goal.status, event, opts);
  if (!result.ok) return result;
  db.prepare(`UPDATE goals SET status = ? WHERE id = ?`).run(result.to, goal.id);
  insertEvent(db, {
    actorType: 'daemon',
    factoryId: goal.factory_id,
    goalId: goal.id,
    kind: 'state',
    message: `${goal.status} -> ${result.to} (${event})`,
  });
  return result;
}

export function dispatchQueuedGoals(db: DatabaseSync): { dispatched: number; skipped: number } {
  const queued = db
    .prepare(
      `SELECT id, repo_id FROM goals WHERE status = 'queued' AND factory_id IS NULL ORDER BY priority DESC, id ASC`,
    )
    .all() as Array<{ id: number; repo_id: number }>;
  let dispatched = 0;
  let skipped = 0;
  for (const goal of queued) {
    const factories = db
      .prepare(`SELECT id, status, expected_account_id FROM factories`)
      .all() as Array<{ id: string; status: string; expected_account_id: number }>;
    const loads: FactoryLoad[] = factories.map((f) => {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS c FROM goals WHERE factory_id = ? AND status IN ('planning','plan_review','running','reviewing','fixing')`,
        )
        .get(f.id) as { c: number };
      return { id: f.id, status: f.status, activeGoals: row.c };
    });
    const repo = db
      .prepare(`SELECT owner_factory_id FROM repos WHERE id = ?`)
      .get(goal.repo_id) as { owner_factory_id: string | null } | undefined;
    const locked = db
      .prepare(
        `SELECT factory_id FROM goals WHERE repo_id = ? AND status IN ('planning','plan_review','running','reviewing','fixing') AND factory_id IS NOT NULL ORDER BY id LIMIT 1`,
      )
      .get(goal.repo_id) as { factory_id: string } | undefined;
    const limitedRow = db
      .prepare(
        `SELECT COUNT(*) AS c FROM claude_accounts WHERE limit_status = 'limited' AND id IN (SELECT expected_account_id FROM factories)`,
      )
      .get() as { c: number };
    const picked = dispatch({
      repoId: goal.repo_id,
      repoLockedFactoryId: locked?.factory_id ?? null,
      ownerFactoryId: repo?.owner_factory_id ?? null,
      accountLimited: limitedRow.c > 0,
      factories: loads,
    });
    const full = getGoal(db, goal.id);
    if (!full) {
      skipped += 1;
      continue;
    }
    if (!picked) {
      skipped += 1;
      insertEvent(db, {
        actorType: 'daemon',
        goalId: goal.id,
        kind: 'dispatch',
        message: 'no factory available',
        data: { repo_id: goal.repo_id },
      });
      continue;
    }
    db.prepare(`UPDATE goals SET factory_id = ? WHERE id = ?`).run(picked.factoryId, goal.id);
    const updated = getGoal(db, goal.id);
    if (updated) setGoalStatus(db, updated, 'dispatch');
    insertEvent(db, {
      actorType: 'daemon',
      factoryId: picked.factoryId,
      goalId: goal.id,
      kind: 'dispatch',
      message: `dispatched to ${picked.factoryId}`,
      data: { factory_id: picked.factoryId, reason: picked.reason },
    });
    dispatched += 1;
  }
  return { dispatched, skipped };
}

export function applyPendingControls(
  db: DatabaseSync,
  goalId: number,
): { paused: boolean; cancelled: boolean } {
  const goal = getGoal(db, goalId);
  if (!goal) return { paused: false, cancelled: false };
  const controls = db
    .prepare(
      `SELECT id, action, payload, requested_by FROM controls WHERE goal_id = ? AND applied_at IS NULL ORDER BY id ASC`,
    )
    .all(goalId) as Array<{ id: number; action: string; payload: string | null; requested_by: number }>;
  let paused = goal.status === 'paused';
  let cancelled = goal.status === 'cancelled';
  for (const control of controls) {
    let payload: Record<string, unknown> = {};
    try {
      payload = control.payload ? (JSON.parse(control.payload) as Record<string, unknown>) : {};
    } catch {
      payload = {};
    }
    let result = 'applied';
    const current = getGoal(db, goalId);
    if (!current) break;
    if (control.action === 'pause') {
      const r = setGoalStatus(db, current, 'pause');
      if (r.ok) paused = true;
      else result = 'ignored: cannot pause';
    } else if (control.action === 'cancel') {
      const r = setGoalStatus(db, current, 'cancel');
      if (r.ok) cancelled = true;
      else result = 'ignored: cannot cancel';
    } else if (control.action === 'resume') {
      const resumeTo = typeof payload['resume_to'] === 'string' ? (payload['resume_to'] as GoalStatus) : undefined;
      if (!resumeTo) {
        result = 'ignored: resume_to missing';
      } else {
        const r = setGoalStatus(db, current, 'resume', { resumeTo });
        if (r.ok) paused = false;
        else result = 'ignored: cannot resume';
      }
    } else if (control.action === 'reassign') {
      const target = typeof payload['factory_id'] === 'string' ? payload['factory_id'] : null;
      if (current.status !== 'queued' || !target) {
        result = 'ignored: reassign only while queued';
      } else {
        db.prepare(`UPDATE goals SET factory_id = ? WHERE id = ?`).run(target, goalId);
        result = 'reassigned';
      }
    } else if (control.action === 'reprioritize') {
      const priority = typeof payload['priority'] === 'number' ? payload['priority'] : null;
      if (priority === null) result = 'ignored: priority missing';
      else db.prepare(`UPDATE goals SET priority = ? WHERE id = ?`).run(priority, goalId);
    } else if (control.action === 'start') {
      setGoalStatus(db, current, 'start');
    } else {
      result = 'noted';
    }
    db.prepare(`UPDATE controls SET applied_at = datetime('now'), result = ? WHERE id = ?`).run(
      result,
      control.id,
    );
    insertEvent(db, {
      actorType: 'human',
      operatorId: control.requested_by,
      goalId,
      kind: 'human_action',
      message: `control ${control.action}: ${result}`,
    });
  }
  return { paused, cancelled };
}

export interface ToolCall {
  name: string;
  input: unknown;
}

export function extractToolCalls(message: unknown): ToolCall[] {
  if (typeof message !== 'object' || message === null) return [];
  const record = message as Record<string, unknown>;
  if (record['type'] === 'tool_use' && typeof record['tool_name'] === 'string') {
    return [{ name: record['tool_name'], input: record['input'] }];
  }
  if (record['type'] === 'assistant' && typeof record['tool_name'] === 'string') {
    return [{ name: record['tool_name'], input: record['input'] }];
  }
  if (Array.isArray(record['tool_calls'])) {
    const out: ToolCall[] = [];
    for (const call of record['tool_calls']) {
      if (typeof call === 'object' && call !== null) {
        const c = call as Record<string, unknown>;
        if (typeof c['name'] === 'string') out.push({ name: c['name'], input: c['input'] });
      }
    }
    return out;
  }
  return [];
}

export interface RunSessionInput {
  goalId: number;
  taskId: number | null;
  role: SessionRole;
  factoryId: string;
  trigger: RunTrigger;
  prompt: string;
  cwd?: string;
  sessionId?: string;
}

export interface RunSessionOutcome {
  runId: number;
  sessionId: string | null;
  result: ResultLike | null;
  toolCalls: ToolCall[];
  limited: boolean;
  accountOk: boolean;
  accountReason: string;
  costUsd: number | null;
}

export async function runSession(
  db: DatabaseSync,
  deps: LoopDeps,
  input: RunSessionInput,
): Promise<RunSessionOutcome> {
  const factory = db
    .prepare(`SELECT daily_budget_usd FROM factories WHERE id = ?`)
    .get(input.factoryId) as { daily_budget_usd: number | null } | undefined;
  const spent = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS s FROM runs WHERE factory_id = ? AND date(started_at) = date('now')`,
    )
    .get(input.factoryId) as { s: number };
  if (!canStartRun(spent.s, factory?.daily_budget_usd ?? null)) {
    insertEvent(db, {
      actorType: 'daemon',
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'limit',
      message: 'daily budget reached',
    });
    return {
      runId: 0,
      sessionId: null,
      result: null,
      toolCalls: [],
      limited: true,
      accountOk: true,
      accountReason: 'ok',
      costUsd: null,
    };
  }
  const runId = insertRun(db, {
    goalId: input.goalId,
    taskId: input.taskId,
    role: input.role,
    factoryId: input.factoryId,
    trigger: input.trigger,
    sessionId: input.sessionId ?? null,
    sdkVersion: CURRENT_SDK_VERSION,
  });
  const handle = deps.sdk.query({
    prompt: input.prompt,
    sessionId: input.sessionId,
    cwd: input.cwd,
  });
  const info = await handle.accountInfo();
  const account = checkRunAccount(info, {
    email: deps.expectedAccount.email,
    orgName: deps.expectedAccount.orgName,
  });
  if (!account.ok) {
    const cost = computeRunCost(null, null);
    finishRun(db, runId, {
      sessionId: null,
      claudeAccountId: null,
      accountVerified: false,
      cost,
      result: null,
    });
    markRunHot(db, runId);
    insertEvent(db, {
      actorType: 'daemon',
      runId,
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'account_mismatch',
      message: `account check failed: ${account.reason}`,
    });
    return {
      runId,
      sessionId: null,
      result: null,
      toolCalls: [],
      limited: false,
      accountOk: false,
      accountReason: account.reason,
      costUsd: null,
    };
  }
  const outcome = await drainQuery(handle);
  let limited = false;
  const toolCalls: ToolCall[] = [];
  let seq = 0;
  for (const message of outcome.messages) {
    const signal = detectLimitSignal(message);
    if (signal.limited) {
      limited = true;
      db.prepare(
        `UPDATE claude_accounts SET limit_status = 'limited', limited_until = ?, rate_limit_type = ?, rate_limit_seen_at = datetime('now') WHERE id = ?`,
      ).run(signal.resetsAtIso, signal.rateLimitType, deps.expectedAccount.claudeAccountId);
    }
    toolCalls.push(...extractToolCalls(message));
    const record = (typeof message === 'object' && message !== null ? message : {}) as Record<
      string,
      unknown
    >;
    storeRunMessage(db, runId, seq, {
      type: typeof record['type'] === 'string' ? (record['type'] as string) : 'other',
      subtype: typeof record['subtype'] === 'string' ? (record['subtype'] as string) : undefined,
      toolName:
        typeof record['tool_name'] === 'string' ? (record['tool_name'] as string) : undefined,
      body: message,
    });
    seq += 1;
  }
  const prev = outcome.sessionId ? prevSessionCumUsd(db, outcome.sessionId) : null;
  const cost = computeRunCost(outcome.result, prev);
  finishRun(db, runId, {
    sessionId: outcome.sessionId,
    claudeAccountId: deps.expectedAccount.claudeAccountId,
    accountVerified: true,
    cost,
    result: outcome.result,
  });
  markRunHot(db, runId);
  return {
    runId,
    sessionId: outcome.sessionId,
    result: outcome.result,
    toolCalls,
    limited,
    accountOk: true,
    accountReason: 'ok',
    costUsd: cost.costUsd,
  };
}

export function spentTodayUsd(db: DatabaseSync, factoryId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS s FROM runs WHERE factory_id = ? AND date(started_at) = date('now')`,
    )
    .get(factoryId) as { s: number };
  return row.s;
}

export function approvePlan(
  db: DatabaseSync,
  planId: number,
  operatorId: number,
): { ok: boolean; reason?: string } {
  const plan = db
    .prepare(`SELECT id, goal_id, body, status FROM plans WHERE id = ?`)
    .get(planId) as { id: number; goal_id: number; body: string; status: string } | undefined;
  if (!plan) return { ok: false, reason: 'plan not found' };
  if (plan.status !== 'proposed') return { ok: false, reason: 'plan not proposed' };
  const goal = getGoal(db, plan.goal_id);
  if (!goal) return { ok: false, reason: 'goal not found' };
  if (goal.status !== 'plan_review') return { ok: false, reason: 'goal not in plan_review' };
  db.prepare(
    `UPDATE plans SET status = 'approved', decided_by = ?, decided_at = datetime('now') WHERE id = ?`,
  ).run(operatorId, planId);
  db.prepare(
    `UPDATE human_requests SET status = 'answered', answer = 'approved', answered_by = ?, answered_at = datetime('now') WHERE plan_id = ? AND status = 'open'`,
  ).run(operatorId, planId);
  const draft = JSON.parse(plan.body) as PlanSubmissionDraft;
  const tasks = normalizePlanTasks(draft.tasks ?? []);
  for (const task of tasks) {
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'todo')`,
    ).run(
      plan.goal_id,
      plan.id,
      task.key,
      task.kind,
      task.title,
      JSON.stringify(task.contract),
      JSON.stringify(task.depends_on),
    );
  }
  for (const decision of draft.decisions ?? []) {
    if (!decision.topic || !decision.choice) continue;
    db.prepare(
      `INSERT INTO decisions (goal_id, topic, choice, rationale, source, status) VALUES (?, ?, ?, ?, 'plan', 'active')`,
    ).run(plan.goal_id, decision.topic, decision.choice, decision.rationale ?? null);
  }
  const result = setGoalStatus(db, goal, 'approve');
  insertEvent(db, {
    actorType: 'human',
    operatorId,
    goalId: plan.goal_id,
    kind: 'plan_approve',
    message: `plan ${planId} approved`,
  });
  return { ok: result.ok, reason: result.reason };
}

export function rejectPlan(
  db: DatabaseSync,
  planId: number,
  operatorId: number,
  note: string | null,
): { ok: boolean; reason?: string } {
  const plan = db
    .prepare(`SELECT id, goal_id, body, status FROM plans WHERE id = ?`)
    .get(planId) as { id: number; goal_id: number; body: string; status: string } | undefined;
  if (!plan) return { ok: false, reason: 'plan not found' };
  if (plan.status !== 'proposed') return { ok: false, reason: 'plan not proposed' };
  const goal = getGoal(db, plan.goal_id);
  if (!goal) return { ok: false, reason: 'goal not found' };
  if (goal.status !== 'plan_review') return { ok: false, reason: 'goal not in plan_review' };
  db.prepare(
    `UPDATE plans SET status = 'rejected', decided_by = ?, decided_note = ?, decided_at = datetime('now') WHERE id = ?`,
  ).run(operatorId, note, planId);
  db.prepare(
    `UPDATE human_requests SET status = 'answered', answer = ?, answered_by = ?, answered_at = datetime('now') WHERE plan_id = ? AND status = 'open'`,
  ).run(note ? `rejected: ${note}` : 'rejected', operatorId, planId);
  const result = setGoalStatus(db, goal, 'reject');
  insertEvent(db, {
    actorType: 'human',
    operatorId,
    goalId: plan.goal_id,
    kind: 'plan_reject',
    message: `plan ${planId} rejected`,
  });
  return { ok: result.ok, reason: result.reason };
}

export async function runGoalStep(
  db: DatabaseSync,
  deps: LoopDeps,
  goalId: number,
): Promise<{ goalId: number; status: GoalStatus; prBranch: string | null }> {
  let prBranch: string | null = null;
  for (let step = 0; step < 12; step += 1) {
    const goal = getGoal(db, goalId);
    if (!goal) throw new Error(`goal not found: ${goalId}`);
    const status = goal.status;
    if (
      status === 'done' ||
      status === 'cancelled' ||
      status === 'failed' ||
      status === 'waiting_human' ||
      status === 'limited' ||
      status === 'paused' ||
      status === 'ready_to_merge'
    ) {
      return { goalId, status, prBranch };
    }
    if (status === 'draft') {
      setGoalStatus(db, goal, 'start');
      continue;
    }
    if (status === 'queued') {
      dispatchQueuedGoals(db);
      const after = getGoal(db, goalId);
      if (!after) return { goalId, status: 'queued', prBranch };
      if (after.status === 'queued' && after.factory_id) {
        setGoalStatus(db, after, 'dispatch');
        continue;
      }
      if (after.status === 'queued') return { goalId, status: 'queued', prBranch };
      continue;
    }
    if (status === 'planning') {
      const outcome = await runSession(db, deps, {
        goalId,
        taskId: null,
        role: 'planner',
        factoryId: goal.factory_id ?? '',
        trigger: 'start',
        prompt: `Plan goal ${goalId}: ${goal.title}`,
      });
      if (!outcome.accountOk) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'account_mismatch');
        return { goalId, status: getGoal(db, goalId)?.status ?? 'failed', prBranch };
      }
      if (outcome.limited) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'pause');
        return { goalId, status: 'paused', prBranch };
      }
      const call = outcome.toolCalls.find((c) => c.name === 'submit_plan');
      if (!call) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'pause');
        return { goalId, status: 'paused', prBranch };
      }
      const draft = call.input as PlanSubmissionDraft;
      const errors = validatePlanSubmission(draft);
      if (errors.length > 0) {
        insertEvent(db, {
          actorType: 'daemon',
          runId: outcome.runId,
          factoryId: goal.factory_id,
          goalId,
          kind: 'error',
          message: `plan validation failed: ${errors.join('; ')}`,
        });
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'pause');
        return { goalId, status: 'paused', prBranch };
      }
      const versionRow = db
        .prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM plans WHERE goal_id = ?`)
        .get(goalId) as { v: number };
      const version = versionRow.v + 1;
      const planRow = db
        .prepare(
          `INSERT INTO plans (goal_id, version, summary, body, run_id, status) VALUES (?, ?, ?, ?, ?, 'proposed')`,
        )
        .run(goalId, version, draft.summary ?? '', JSON.stringify(draft), outcome.runId);
      const planId = Number(planRow.lastInsertRowid);
      db.prepare(
        `INSERT INTO human_requests (goal_id, kind, prompt, plan_id, created_run_id) VALUES (?, 'plan_approval', ?, ?, ?)`,
      ).run(goalId, draft.summary ?? '', planId, outcome.runId);
      const current = getGoal(db, goalId);
      if (current) setGoalStatus(db, current, 'submit_plan');
      continue;
    }
    if (status === 'plan_review') {
      const plan = db
        .prepare(
          `SELECT id, body FROM plans WHERE goal_id = ? AND status = 'proposed' ORDER BY version DESC LIMIT 1`,
        )
        .get(goalId) as { id: number; body: string } | undefined;
      if (!plan) return { goalId, status, prBranch };
      const approve = deps.approvePlan ? deps.approvePlan(goalId, plan.id) : false;
      const current = getGoal(db, goalId);
      if (!current) return { goalId, status, prBranch };
      if (!approve) {
        rejectPlan(db, plan.id, current.created_by, null);
        return { goalId, status: 'planning', prBranch };
      }
      approvePlan(db, plan.id, current.created_by);
      continue;
    }
    if (status === 'running' || status === 'fixing') {
      const kind = status === 'running' ? 'implement' : 'fix';
      const done = await runTaskStage(db, deps, goal, kind);
      if (!done.ok) {
        return { goalId, status: getGoal(db, goalId)?.status ?? status, prBranch };
      }
      if (status === 'running') {
        const pr = buildPrPayload(db, deps, goal);
        if (!pr.ok) {
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'escalate');
          return { goalId, status: 'waiting_human', prBranch };
        }
        prBranch = pr.branch;
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'all_done_pr');
        continue;
      }
      const current = getGoal(db, goalId);
      if (current) setGoalStatus(db, current, 'fix_done');
      continue;
    }
    if (status === 'reviewing') {
      const outcome = await runSession(db, deps, {
        goalId,
        taskId: null,
        role: 'review',
        factoryId: goal.factory_id ?? '',
        trigger: 'start',
        prompt: `Review goal ${goalId}: ${goal.title}`,
      });
      if (!outcome.accountOk) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'account_mismatch');
        return { goalId, status: getGoal(db, goalId)?.status ?? 'failed', prBranch };
      }
      if (outcome.limited) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'limit');
        return { goalId, status: 'limited', prBranch };
      }
      const call = outcome.toolCalls.find((c) => c.name === 'submit_review');
      if (!call) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'escalate');
        return { goalId, status: 'waiting_human', prBranch };
      }
      const review = call.input as {
        verdict?: string;
        findings?: Array<{ summary?: string }>;
        assumptions?: Array<{ decision_id?: number; verdict?: string; reason?: string }>;
      };
      const errors = validateReviewSubmission(review);
      if (errors.length > 0) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'escalate');
        return { goalId, status: 'waiting_human', prBranch };
      }
      db.prepare(
        `INSERT INTO artifacts (goal_id, run_id, kind, ref, note) VALUES (?, ?, 'review', ?, ?)`,
      ).run(goalId, outcome.runId, `review:${outcome.runId}`, review.verdict ?? '');
      if (review.verdict === 'pass') {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'review_pass');
        db.prepare(
          `INSERT INTO human_requests (goal_id, kind, prompt, created_run_id) VALUES (?, 'merge_ready', ?, ?)`,
        ).run(goalId, `PR ready for goal ${goalId}`, outcome.runId);
        return { goalId, status: 'ready_to_merge', prBranch };
      }
      const rounds = goal.fix_rounds + 1;
      db.prepare(`UPDATE goals SET fix_rounds = ? WHERE id = ?`).run(rounds, goalId);
      for (const assumption of review.assumptions ?? []) {
        if (assumption.verdict !== 'rejected' || !assumption.decision_id) continue;
        const source = db
          .prepare(`SELECT contract FROM tasks WHERE goal_id = ? AND kind = 'implement' ORDER BY id LIMIT 1`)
          .get(goalId) as { contract: string } | undefined;
        db.prepare(
          `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status) VALUES (?, (SELECT MAX(plan_id) FROM tasks WHERE goal_id = ?), ?, 'fix', ?, ?, '[]', 'todo')`,
        ).run(goalId, goalId, `fix-${assumption.decision_id}`, `Fix assumption ${assumption.decision_id}`, source?.contract ?? '{}');
      }
      const current = getGoal(db, goalId);
      if (current) setGoalStatus(db, current, 'review_changes', { fixRounds: rounds });
      return { goalId, status: getGoal(db, goalId)?.status ?? 'fixing', prBranch };
    }
    return { goalId, status, prBranch };
  }
  const final = getGoal(db, goalId);
  return { goalId, status: final?.status ?? 'failed', prBranch };
}

export interface TaskStageResult {
  ok: boolean;
}

export async function runTaskStage(
  db: DatabaseSync,
  deps: LoopDeps,
  goal: GoalRow,
  kind: 'implement' | 'fix',
): Promise<TaskStageResult> {
  const tasks = db
    .prepare(
      `SELECT id, key, title, contract, depends_on, status, attempts FROM tasks WHERE goal_id = ? AND kind = ? ORDER BY id ASC`,
    )
    .all(goal.id, kind) as Array<{
    id: number;
    key: string;
    title: string;
    contract: string;
    depends_on: string;
    status: TaskStatus;
    attempts: number;
  }>;
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  const verify = deps.verify ?? defaultVerify;
  for (const task of tasks) {
    if (task.status === 'done') continue;
    if (task.status === 'failed' || task.status === 'cancelled') {
      return { ok: false };
    }
    let depsDone = true;
    try {
      const depsList = JSON.parse(task.depends_on) as string[];
      for (const depKey of depsList) {
        const depTask = byKey.get(depKey);
        if (depTask && depTask.status !== 'done') depsDone = false;
      }
    } catch {
      depsDone = false;
    }
    if (!depsDone) continue;
    if (task.attempts >= 2) {
      db.prepare(`UPDATE tasks SET status = 'failed' WHERE id = ?`).run(task.id);
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'escalate');
      return { ok: false };
    }
    const contract = JSON.parse(task.contract) as { verify_cmd: string };
    db.prepare(`UPDATE tasks SET status = 'running', attempts = attempts + 1, started_at = datetime('now') WHERE id = ?`).run(
      task.id,
    );
    const factoryId = goal.factory_id ?? '';
    const branch = branchName(factoryId, goal.id, task.key);
    const worktreeRel = worktreePath(factoryId, goal.id, task.id);
    const worktreeAbs = path.join(deps.workRoot, worktreeRel);
    const repo = db
      .prepare(`SELECT default_branch FROM repos WHERE id = ?`)
      .get(goal.repo_id) as { default_branch: string };
    try {
      executeGit(buildFetchCommand(deps.repoRoot));
      executeGit(buildWorktreeAddCommand(deps.repoRoot, worktreeAbs, branch, repo.default_branch));
    } catch {
      db.prepare(`UPDATE tasks SET status = 'failed' WHERE id = ?`).run(task.id);
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'escalate');
      return { ok: false };
    }
    db.prepare(`UPDATE tasks SET worktree_path = ?, branch = ? WHERE id = ?`).run(
      worktreeRel,
      branch,
      task.id,
    );
    const outcome = await runSession(db, deps, {
      goalId: goal.id,
      taskId: task.id,
      role: kind === 'fix' ? 'fix' : 'implement',
      factoryId,
      trigger: kind === 'fix' ? 'resume_fix' : 'start',
      prompt: `${kind} task ${task.key}: ${task.title}`,
      cwd: worktreeAbs,
    });
    if (!outcome.accountOk) {
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'account_mismatch');
      return { ok: false };
    }
    if (outcome.limited) {
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'limit');
      return { ok: false };
    }
    const verified = verify(contract.verify_cmd, worktreeAbs);
    let headOk = false;
    try {
      executeGit(['git', '-C', worktreeAbs, 'rev-parse', 'HEAD']);
      headOk = true;
    } catch {
      headOk = false;
    }
    if (verified && headOk) {
      db.prepare(`UPDATE tasks SET status = 'done', finished_at = datetime('now') WHERE id = ?`).run(
        task.id,
      );
      task.status = 'done';
      continue;
    }
    db.prepare(`UPDATE tasks SET status = 'failed' WHERE id = ?`).run(task.id);
    const current = getGoal(db, goal.id);
    if (current) setGoalStatus(db, current, 'escalate');
    return { ok: false };
  }
  const remaining = db
    .prepare(`SELECT COUNT(*) AS c FROM tasks WHERE goal_id = ? AND kind = ? AND status != 'done'`)
    .get(goal.id, kind) as { c: number };
  return { ok: remaining.c === 0 };
}

export function buildPrPayload(
  db: DatabaseSync,
  deps: LoopDeps,
  goal: GoalRow,
): { ok: boolean; branch: string; title: string; body: string; pushCommand: string[]; prCommand: string[] } {
  const task = db
    .prepare(`SELECT branch FROM tasks WHERE goal_id = ? AND kind = 'implement' ORDER BY id LIMIT 1`)
    .get(goal.id) as { branch: string | null } | undefined;
  const branch = task?.branch ?? '';
  const factoryId = goal.factory_id ?? '';
  const branchCheck = validateBranchForPush(branch, factoryId, goal.id);
  if (!branchCheck.ok) return { ok: false, branch, title: '', body: '', pushCommand: [], prCommand: [] };
  const existing = db
    .prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE goal_id = ? AND kind = 'pr'`)
    .get(goal.id) as { c: number };
  if (!checkOnePrPerGoal(existing.c).ok) {
    return { ok: false, branch, title: '', body: '', pushCommand: [], prCommand: [] };
  }
  const repo = db
    .prepare(`SELECT default_branch FROM repos WHERE id = ?`)
    .get(goal.repo_id) as { default_branch: string };
  const title = goal.title;
  const body = `Goal ${goal.id}: ${goal.title}\nBranch: ${branch}\nBase: ${repo.default_branch}`;
  const pushCommand = buildPushCommand(branch, 'daemon');
  const prCommand = buildPrCreateCommand(title, body, repo.default_branch, 'daemon');
  db.prepare(
    `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (?, 'branch', ?, ?)`,
  ).run(goal.id, branch, title);
  db.prepare(`INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (?, 'pr', ?, ?)`).run(
    goal.id,
    `pr:${branch}`,
    title,
  );
  insertEvent(db, {
    actorType: 'daemon',
    factoryId,
    goalId: goal.id,
    kind: 'push',
    message: pushCommand.join(' '),
  });
  insertEvent(db, {
    actorType: 'daemon',
    factoryId,
    goalId: goal.id,
    kind: 'pr',
    message: prCommand.join(' '),
    data: { title, body, base: repo.default_branch },
  });
  return { ok: true, branch, title, body, pushCommand, prCommand };
}

export async function runLoop(db: DatabaseSync, deps: LoopDeps): Promise<LoopSummary> {
  const summary: LoopSummary = {
    dispatched: 0,
    skipped: 0,
    advanced: 0,
    readyToMerge: 0,
    waitingHuman: 0,
    limited: 0,
    failed: 0,
  };
  const dispatchResult = dispatchQueuedGoals(db);
  summary.dispatched = dispatchResult.dispatched;
  summary.skipped = dispatchResult.skipped;
  const active = db
    .prepare(
      `SELECT id FROM goals WHERE status IN ('planning','plan_review','running','reviewing','fixing') ORDER BY priority DESC, id ASC`,
    )
    .all() as Array<{ id: number }>;
  for (const row of active) {
    const controls = applyPendingControls(db, row.id);
    if (controls.cancelled) {
      summary.failed += 1;
      continue;
    }
    if (controls.paused) {
      summary.waitingHuman += 1;
      continue;
    }
    const result = await runGoalStep(db, deps, row.id);
    summary.advanced += 1;
    if (result.status === 'ready_to_merge') summary.readyToMerge += 1;
    else if (result.status === 'waiting_human' || result.status === 'paused') summary.waitingHuman += 1;
    else if (result.status === 'limited') summary.limited += 1;
    else if (result.status === 'failed') summary.failed += 1;
  }
  return summary;
}

export async function startDaemon(
  options: DaemonOptions = {},
  loopDeps?: LoopDeps,
): Promise<void> {
  const dbPath = resolveDbPath(options);
  const env = ensureUserEnv(process.env);
  const db = openDatabase(dbPath);
  try {
    const check = checkSchemaVersion(db);
    if (!check.ok) {
      throw new Error(
        `schema version mismatch: db=${check.version}, expected=${LATEST_SCHEMA_VERSION}. ` +
          `Refusing to start. Apply migrations with the web process first.`,
      );
    }
    if (!loopDeps) {
      console.log(
        `factory-daemon ready: db=${dbPath} schema=${check.version} ` +
          `sdk=${CURRENT_SDK_VERSION} user=${env['USER']} loop=${LOOP_NOT_CONFIGURED}`,
      );
      return;
    }
    const summary = await runLoop(db, loopDeps);
    console.log(
      `factory-daemon loop done: db=${dbPath} schema=${check.version} ` +
        `sdk=${CURRENT_SDK_VERSION} user=${env['USER']} summary=${JSON.stringify(summary)}`,
    );
  } finally {
    db.close();
  }
}

if (process.argv[1]?.endsWith('main.ts')) {
  startDaemon().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
