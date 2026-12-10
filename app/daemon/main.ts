import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, getSchemaVersion } from '../shared/db.ts';
import { transition } from './machine.ts';
import type { TransitionResult } from './machine.ts';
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
  buildSdkToolGuard,
} from './sessions.ts';
import { collectKnownSecrets } from './redact.ts';
import { loadOAuthTokenFile } from './launchd.ts';
import {
  parseVerifyCommand,
  VERIFY_TIMEOUT_MS,
} from './tools.ts';
import type { SdkQueryFactory, ResultLike } from './sessions.ts';
import {
  validatePlanSubmission,
  normalizePlanTasks,
  validateBranchForPush,
  checkOnePrPerGoal,
  validateReviewSubmission,
} from './tools.ts';
import type { PlanSubmissionDraft } from './tools.ts';
import { branchName, worktreePath, buildFetchCommand, buildWorktreeAddCommand, buildPushCommand, buildPrCreateCommand, buildWorktreeRemoveCommand } from './git.ts';
import { detectLimitSignal, canStartRun } from './limits.ts';
import { storeRunMessage, markRunHot, mergeToolResultFile } from './run_messages.ts';
import { archiveEligibleRuns, transcriptQuota, parseSqliteTs } from './archive.ts';
import { parsePrView, defaultViewPr } from './merge.ts';
import {
  recordAssumption,
  resolveBlock,
  judgeAssumptions,
  shouldRunBlockBatch,
} from './questions.ts';
import {
  ensureFactories,
  enabledFactoryIds,
  canStartRunAccountWide,
  canStartRunInFactory,
  knowledgePrompt,
} from './expansion.ts';

export const LATEST_SCHEMA_VERSION = 3;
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
  transcriptsDir?: string;
  viewPr?: (branch: string) => string;
  expectedAccount: { email: string; orgName: string; claudeAccountId: number };
  approvePlan?: (goalId: number, planId: number) => boolean;
  executeGit?: (argv: string[]) => void;
  verify?: (cmd: string, cwd: string) => boolean;
  knownSecrets?: ReadonlyArray<{ name: string; value: string }>;
}

export function collectDaemonKnownSecrets(
  env: Record<string, string | undefined> = process.env,
): Array<{ name: string; value: string }> {
  const secrets = collectKnownSecrets(env);
  const tokenFile = env['CLAUDE_CODE_OAUTH_TOKEN_FILE'];
  if (tokenFile) {
    const token = loadOAuthTokenFile(tokenFile);
    if (token) secrets.push({ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: token });
  }
  return secrets;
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

export function scrubbedVerifyEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key.startsWith('CLAUDE_CODE_OAUTH_TOKEN') || key === 'GH_TOKEN' || key.startsWith('GH_TOKEN_')) {
      delete out[key];
    }
  }
  return out;
}

export function runVerifyCommand(
  cmd: string,
  cwd: string,
): { ok: boolean; exitCode: number | null; argv: string[] } {
  const parsed = parseVerifyCommand(cmd);
  if (!parsed.ok) {
    console.log(`verify rejected: ${cmd} (${parsed.reason})`);
    return { ok: false, exitCode: null, argv: [] };
  }
  try {
    execFileSync(parsed.argv[0], parsed.argv.slice(1), {
      cwd,
      stdio: 'pipe',
      timeout: VERIFY_TIMEOUT_MS,
      env: scrubbedVerifyEnv(),
    });
    console.log(`verify: ${parsed.argv.join(' ')} exit=0`);
    return { ok: true, exitCode: 0, argv: parsed.argv };
  } catch (err) {
    const status =
      typeof err === 'object' && err !== null && 'status' in err
        ? (err as { status: unknown }).status
        : null;
    const exitCode = typeof status === 'number' ? status : null;
    console.log(`verify: ${parsed.argv.join(' ')} exit=${exitCode ?? 'signal/timeout'}`);
    return { ok: false, exitCode, argv: parsed.argv };
  }
}

export function defaultVerify(cmd: string, cwd: string): boolean {
  return runVerifyCommand(cmd, cwd).ok;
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
): TransitionResult {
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
      .prepare(`SELECT id, status, expected_account_id, max_concurrency FROM factories`)
      .all() as Array<{
      id: string;
      status: string;
      expected_account_id: number;
      max_concurrency: number;
    }>;
    const enabled = new Set(enabledFactoryIds(db));
    const loads: FactoryLoad[] = factories.map((f) => {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS c FROM goals WHERE factory_id = ? AND status IN ('planning','plan_review','running','reviewing','fixing')`,
        )
        .get(f.id) as { c: number };
      return {
        id: f.id,
        status: f.status,
        activeGoals: row.c,
        maxConcurrency: f.max_concurrency,
        enabled: enabled.has(f.id),
      };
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
  toolResultFiles?: Array<{ toolUseId: string; content: string }>;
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
  quotaBlocked: boolean;
  concurrencyBlocked: boolean;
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
  if (deps.transcriptsDir) {
    const quota = transcriptQuota(db, deps.transcriptsDir);
    if (quota.level === 'block') {
      insertEvent(db, {
        actorType: 'daemon',
        factoryId: input.factoryId,
        goalId: input.goalId,
        taskId: input.taskId,
        kind: 'quota',
        message: 'transcript quota reached, new runs blocked',
        data: { used_bytes: quota.usedBytes, quota_bytes: quota.quotaBytes },
      });
      return {
        runId: 0,
        sessionId: null,
        result: null,
        toolCalls: [],
        limited: false,
        accountOk: true,
        accountReason: 'ok',
        costUsd: null,
        quotaBlocked: true,
        concurrencyBlocked: false,
      };
    }
  }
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
      quotaBlocked: false,
      concurrencyBlocked: false,
    };
  }
  if (!canStartRunAccountWide(db) || !canStartRunInFactory(db, input.factoryId)) {
    insertEvent(db, {
      actorType: 'daemon',
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'concurrency',
      message: 'concurrency cap reached, run deferred to next loop',
    });
    return {
      runId: 0,
      sessionId: null,
      result: null,
      toolCalls: [],
      limited: false,
      accountOk: true,
      accountReason: 'ok',
      costUsd: null,
      quotaBlocked: false,
      concurrencyBlocked: true,
    };
  }
  const knownSecrets = deps.knownSecrets ?? [];
  const runId = insertRun(db, {
    goalId: input.goalId,
    taskId: input.taskId,
    role: input.role,
    factoryId: input.factoryId,
    trigger: input.trigger,
    sessionId: input.sessionId ?? null,
    sdkVersion: CURRENT_SDK_VERSION,
  });
  const guard = buildSdkToolGuard(input.cwd ?? deps.workRoot);
  const handle = deps.sdk.query({
    prompt: input.prompt,
    sessionId: input.sessionId,
    cwd: input.cwd,
    allowedTools: guard.allowedTools,
    canUseTool: guard.canUseTool,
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
      quotaBlocked: false,
      concurrencyBlocked: false,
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
    }, knownSecrets);
    seq += 1;
  }
  for (const call of toolCalls) {
    const callInput = (typeof call.input === 'object' && call.input !== null
      ? call.input
      : {}) as Record<string, unknown>;
    if (call.name === 'record_assumption') {
      const topic = callInput['topic'];
      const choice = callInput['choice'];
      if (typeof topic === 'string' && typeof choice === 'string') {
        recordAssumption(db, {
          goalId: input.goalId,
          taskId: input.taskId,
          runId,
          topic,
          choice,
          rationale: typeof callInput['rationale'] === 'string' ? (callInput['rationale'] as string) : null,
        });
      }
    } else if (call.name === 'block') {
      const topic = callInput['topic'];
      const detail = callInput['detail'];
      if (typeof topic === 'string' && typeof detail === 'string' && input.taskId !== null) {
        const blockRow = db
          .prepare(
            `INSERT INTO blocks (task_id, goal_id, topic, detail, options, run_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.taskId,
            input.goalId,
            topic,
            detail,
            typeof callInput['options'] === 'string' ? (callInput['options'] as string) : null,
            runId,
          );
        resolveBlock(db, { blockId: Number(blockRow.lastInsertRowid), goalId: input.goalId, runId });
      }
    } else if (call.name === 'propose_knowledge') {
      const title = callInput['title'];
      const body = callInput['body'];
      if (typeof title === 'string' && typeof body === 'string') {
        const scope = callInput['scope'] === 'repo' ? 'repo' : 'global';
        const repo = db
          .prepare(`SELECT repo_id FROM goals WHERE id = ?`)
          .get(input.goalId) as { repo_id: number } | undefined;
        db.prepare(
          `INSERT INTO knowledge (scope, repo_id, title, body, status, proposed_run_id, source_goal_id)
           VALUES (?, ?, ?, ?, 'proposed', ?, ?)`,
        ).run(scope, scope === 'repo' ? (repo?.repo_id ?? null) : null, title, body, runId, input.goalId);
      }
    }
  }
  for (const file of input.toolResultFiles ?? []) {
    mergeToolResultFile(db, runId, seq, { toolUseId: file.toolUseId, content: file.content }, knownSecrets);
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
    quotaBlocked: false,
    concurrencyBlocked: false,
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
      const knowledge = knowledgePrompt(db, goal.repo_id);
      const outcome = await runSession(db, deps, {
        goalId,
        taskId: null,
        role: 'planner',
        factoryId: goal.factory_id ?? '',
        trigger: 'start',
        prompt: `Plan goal ${goalId}: ${goal.title}${knowledge ? `\n${knowledge}` : ''}`,
      });
      if (outcome.concurrencyBlocked) {
        return { goalId, status: getGoal(db, goalId)?.status ?? status, prBranch };
      }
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
        const verifiedStage = await runTaskStage(db, deps, goal, 'verify');
        if (!verifiedStage.ok) {
          return { goalId, status: getGoal(db, goalId)?.status ?? status, prBranch };
        }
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
      const knowledge = knowledgePrompt(db, goal.repo_id);
      const outcome = await runSession(db, deps, {
        goalId,
        taskId: null,
        role: 'review',
        factoryId: goal.factory_id ?? '',
        trigger: 'start',
        prompt: `Review goal ${goalId}: ${goal.title}${knowledge ? `\n${knowledge}` : ''}`,
      });
      if (outcome.concurrencyBlocked) {
        return { goalId, status: getGoal(db, goalId)?.status ?? status, prBranch };
      }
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
      judgeAssumptions(db, goalId, outcome.runId, review.assumptions ?? []);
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
  kind: 'implement' | 'fix' | 'verify',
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
    let branch = branchName(factoryId, goal.id, task.key);
    let worktreeRel = worktreePath(factoryId, goal.id, task.id);
    if (kind === 'verify') {
      const impl = db
        .prepare(
          `SELECT branch, worktree_path FROM tasks WHERE goal_id = ? AND kind = 'implement' AND worktree_path IS NOT NULL ORDER BY id LIMIT 1`,
        )
        .get(goal.id) as { branch: string; worktree_path: string } | undefined;
      if (!impl) {
        db.prepare(`UPDATE tasks SET status = 'failed' WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate');
        return { ok: false };
      }
      branch = impl.branch;
      worktreeRel = impl.worktree_path;
    }
    const worktreeAbs = path.join(deps.workRoot, worktreeRel);
    const repo = db
      .prepare(`SELECT default_branch FROM repos WHERE id = ?`)
      .get(goal.repo_id) as { default_branch: string };
    if (kind !== 'verify') {
      try {
        executeGit(buildFetchCommand(deps.repoRoot));
        executeGit(buildWorktreeAddCommand(deps.repoRoot, worktreeAbs, branch, repo.default_branch));
      } catch {
        db.prepare(`UPDATE tasks SET status = 'failed' WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate');
        return { ok: false };
      }
    }
    db.prepare(`UPDATE tasks SET worktree_path = ?, branch = ? WHERE id = ?`).run(
      worktreeRel,
      branch,
      task.id,
    );
    const knowledge = knowledgePrompt(db, goal.repo_id);
    const outcome = await runSession(db, deps, {
      goalId: goal.id,
      taskId: task.id,
      role: kind === 'fix' ? 'fix' : kind === 'verify' ? 'verify' : 'implement',
      factoryId,
      trigger: kind === 'fix' ? 'resume_fix' : 'start',
      prompt: `${kind} task ${task.key}: ${task.title}${knowledge ? `\n${knowledge}` : ''}`,
      cwd: worktreeAbs,
    });
    if (outcome.concurrencyBlocked) {
      db.prepare(`UPDATE tasks SET status = 'todo' WHERE id = ?`).run(task.id);
      return { ok: false };
    }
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

export async function resumeInterrupted(
  db: DatabaseSync,
  deps: LoopDeps,
): Promise<{ resumed: number; goals: number[] }> {
  const rows = db
    .prepare(
      `SELECT r.id AS run_id, r.session_id, r.goal_id, r.task_id, r.role, r.factory_id,
              t.worktree_path AS worktree_path
         FROM runs r JOIN goals g ON g.id = r.goal_id
         LEFT JOIN tasks t ON t.id = r.task_id
        WHERE r.ended_at IS NULL AND r.session_id IS NOT NULL
          AND g.status IN ('planning', 'running', 'reviewing', 'fixing')
        ORDER BY r.id ASC`,
    )
    .all() as Array<{
    run_id: number;
    session_id: string;
    goal_id: number;
    task_id: number | null;
    role: string;
    factory_id: string;
    worktree_path: string | null;
  }>;
  const goals: number[] = [];
  for (const row of rows) {
    if (goals.includes(row.goal_id)) continue;
    goals.push(row.goal_id);
    const cost = computeRunCost(null, null);
    finishRun(db, row.run_id, {
      sessionId: row.session_id,
      claudeAccountId: null,
      accountVerified: false,
      cost,
      result: null,
    });
    markRunHot(db, row.run_id);
    insertEvent(db, {
      actorType: 'daemon',
      runId: row.run_id,
      factoryId: row.factory_id,
      goalId: row.goal_id,
      taskId: row.task_id,
      kind: 'restart',
      message: 'interrupted run closed, resuming from last session',
    });
    const cwd = row.worktree_path ? path.join(deps.workRoot, row.worktree_path) : undefined;
    await runSession(db, deps, {
      goalId: row.goal_id,
      taskId: row.task_id,
      role: row.role as SessionRole,
      factoryId: row.factory_id,
      trigger: 'resume_restart',
      prompt: '데몬 재시작으로 중단됨. git status와 계약을 확인하고 이어서 진행',
      cwd,
      sessionId: row.session_id,
    });
  }
  return { resumed: goals.length, goals };
}

export async function probeLimitedGoals(
  db: DatabaseSync,
  deps: LoopDeps,
  nowMs: number = Date.now(),
): Promise<{ probed: number; recovered: number }> {
  const goals = db
    .prepare(`SELECT id, factory_id FROM goals WHERE status = 'limited'`)
    .all() as Array<{ id: number; factory_id: string | null }>;
  let probed = 0;
  let recovered = 0;
  for (const goal of goals) {
    const account = db
      .prepare(
        `SELECT a.id, a.limit_status, a.limited_until
           FROM claude_accounts a JOIN factories f ON f.expected_account_id = a.id
          WHERE f.id = ?`,
      )
      .get(goal.factory_id) as
      | { id: number; limit_status: string; limited_until: string | null }
      | undefined;
    if (!account || account.limit_status !== 'limited') continue;
    if (account.limited_until && parseSqliteTs(account.limited_until) > nowMs) continue;
    const probes = db
      .prepare(
        `SELECT COUNT(*) AS c FROM events
          WHERE kind = 'limit_probe' AND claude_account_id = ? AND date(ts) = date('now')`,
      )
      .get(account.id) as { c: number };
    if (probes.c >= 3) continue;
    probed += 1;
    insertEvent(db, {
      actorType: 'daemon',
      claudeAccountId: account.id,
      factoryId: goal.factory_id,
      goalId: goal.id,
      kind: 'limit_probe',
      message: `limit probe ${probes.c + 1} of 3`,
    });
    const outcome = await runSession(db, deps, {
      goalId: goal.id,
      taskId: null,
      role: 'verify',
      factoryId: goal.factory_id ?? '',
      trigger: 'start',
      prompt: 'limit probe: reply with ok',
    });
    if (outcome.limited || !outcome.accountOk) continue;
    db.prepare(
      `UPDATE claude_accounts SET limit_status = 'ok', limited_until = NULL, rate_limit_type = NULL WHERE id = ?`,
    ).run(account.id);
    const hasTasks = db
      .prepare(`SELECT COUNT(*) AS c FROM tasks WHERE goal_id = ?`)
      .get(goal.id) as { c: number };
    const hasPlans = db
      .prepare(`SELECT COUNT(*) AS c FROM plans WHERE goal_id = ?`)
      .get(goal.id) as { c: number };
    const resumeTo: GoalStatus = hasTasks.c > 0 ? 'running' : hasPlans.c > 0 ? 'planning' : 'queued';
    const current = getGoal(db, goal.id);
    if (current) {
      const result = setGoalStatus(db, current, 'limit_recovered', { resumeTo });
      if (result.ok) recovered += 1;
    }
  }
  return { probed, recovered };
}

export async function drainBlocks(
  db: DatabaseSync,
  deps: LoopDeps,
  goalId: number,
  nowMs: number = Date.now(),
): Promise<{ resolved: number; batched: boolean }> {
  const blocks = db
    .prepare(`SELECT id, run_id FROM blocks WHERE goal_id = ? AND status = 'open' ORDER BY id ASC`)
    .all(goalId) as Array<{ id: number; run_id: number }>;
  let resolved = 0;
  for (const block of blocks) {
    const result = resolveBlock(db, { blockId: block.id, goalId, runId: block.run_id });
    if (result.resolution !== 'batch') resolved += 1;
  }
  const remaining = db
    .prepare(`SELECT COUNT(*) AS c FROM blocks WHERE goal_id = ? AND status = 'open'`)
    .get(goalId) as { c: number };
  if (remaining.c === 0) return { resolved, batched: false };
  const due = shouldRunBlockBatch(db, goalId, nowMs);
  if (!due.due) return { resolved, batched: false };
  const goal = getGoal(db, goalId);
  if (!goal || !goal.factory_id) return { resolved, batched: false };
  const open = db
    .prepare(`SELECT topic, detail FROM blocks WHERE goal_id = ? AND status = 'open' ORDER BY created_at ASC`)
    .all(goalId) as Array<{ topic: string; detail: string }>;
  const listing = open.map((b) => `${b.topic}: ${b.detail}`).join('\n');
  await runSession(db, deps, {
    goalId,
    taskId: null,
    role: 'planner',
    factoryId: goal.factory_id,
    trigger: 'resume_block',
    prompt: `막힌 작업 묶음 처리:\n${listing}`,
  });
  insertEvent(db, {
    actorType: 'daemon',
    factoryId: goal.factory_id,
    goalId,
    kind: 'block_batch',
    message: `planner batch for ${remaining.c} open blocks (${due.reason ?? 'due'})`,
  });
  return { resolved, batched: true };
}

export async function checkMergeReadyGoals(
  db: DatabaseSync,
  deps: LoopDeps,
): Promise<{ checked: number; merged: number; closed: number; open: number; unknown: number }> {
  const summary = { checked: 0, merged: 0, closed: 0, open: 0, unknown: 0 };
  const goals = db
    .prepare(`SELECT id, factory_id, repo_id FROM goals WHERE status = 'ready_to_merge'`)
    .all() as Array<{ id: number; factory_id: string | null; repo_id: number }>;
  const viewPr = deps.viewPr ?? defaultViewPr;
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  for (const goal of goals) {
    summary.checked += 1;
    const artifact = db
      .prepare(
        `SELECT ref FROM artifacts WHERE goal_id = ? AND kind = 'pr' ORDER BY id DESC LIMIT 1`,
      )
      .get(goal.id) as { ref: string } | undefined;
    const branch = artifact ? artifact.ref.replace(/^pr:/, '') : '';
    if (!branch) {
      summary.unknown += 1;
      continue;
    }
    if (branch.startsWith('-')) {
      insertEvent(db, {
        actorType: 'daemon',
        factoryId: goal.factory_id,
        goalId: goal.id,
        kind: 'merge',
        message: `PR branch rejected: starts with -: ${branch}`,
      });
      summary.unknown += 1;
      continue;
    }
    let view;
    try {
      view = parsePrView(viewPr(branch));
    } catch {
      summary.unknown += 1;
      continue;
    }
    const full = getGoal(db, goal.id);
    if (!full) {
      summary.unknown += 1;
      continue;
    }
    if (view.state === 'merged') {
      const result = setGoalStatus(db, full, 'merged');
      if (!result.ok) {
        summary.unknown += 1;
        continue;
      }
      db.prepare(`UPDATE goals SET finished_at = datetime('now') WHERE id = ?`).run(goal.id);
      insertEvent(db, {
        actorType: 'daemon',
        factoryId: goal.factory_id,
        goalId: goal.id,
        kind: 'merge',
        message: `PR merged: ${branch}`,
        data: { merged_at: view.mergedAt },
      });
      const tasks = db
        .prepare(`SELECT worktree_path FROM tasks WHERE goal_id = ? AND worktree_path IS NOT NULL`)
        .all(goal.id) as Array<{ worktree_path: string }>;
      for (const task of tasks) {
        try {
          executeGit(buildWorktreeRemoveCommand(deps.repoRoot, path.join(deps.workRoot, task.worktree_path)));
        } catch {
          insertEvent(db, {
            actorType: 'daemon',
            factoryId: goal.factory_id,
            goalId: goal.id,
            kind: 'cleanup',
            message: `worktree remove failed: ${task.worktree_path}`,
          });
        }
      }
      summary.merged += 1;
      await runSession(db, deps, {
        goalId: goal.id,
        taskId: null,
        role: 'planner',
        factoryId: goal.factory_id ?? '',
        trigger: 'retro',
        prompt: `회고: 목표 ${goal.id}가 merge됐다. 교훈 0~3건을 propose_knowledge로 남긴다`,
      });
    } else if (view.state === 'closed') {
      const result = setGoalStatus(db, full, 'closed_without_merge');
      if (!result.ok) {
        summary.unknown += 1;
        continue;
      }
      insertEvent(db, {
        actorType: 'daemon',
        factoryId: goal.factory_id,
        goalId: goal.id,
        kind: 'merge',
        message: `PR closed without merge: ${branch}`,
      });
      db.prepare(
        `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (?, 'question', ?)`,
      ).run(goal.id, `PR ${branch}가 merge 없이 닫혔다. 다시 열지, 버릴지 정한다`);
      summary.closed += 1;
    } else if (view.state === 'open') {
      summary.open += 1;
    } else {
      summary.unknown += 1;
    }
  }
  return summary;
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
  await resumeInterrupted(db, deps);
  await probeLimitedGoals(db, deps);
  ensureFactories(db, deps.expectedAccount.claudeAccountId);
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
    await drainBlocks(db, deps, row.id);
  }
  if (deps.transcriptsDir) {
    archiveEligibleRuns(db, deps.transcriptsDir);
  }
  if (deps.viewPr) {
    await checkMergeReadyGoals(db, deps);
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
    const knownSecrets = collectDaemonKnownSecrets(env);
    if (!loopDeps) {
      console.log(
        `factory-daemon ready: db=${dbPath} schema=${check.version} ` +
          `sdk=${CURRENT_SDK_VERSION} user=${env['USER']} loop=${LOOP_NOT_CONFIGURED}`,
      );
      return;
    }
    const summary = await runLoop(db, { ...loopDeps, knownSecrets });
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
