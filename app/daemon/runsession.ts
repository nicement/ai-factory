import type { DatabaseSync } from 'node:sqlite';
import type { GoalStatus, TaskStatus, SessionRole, RunTrigger } from '../shared/types.ts';
import {
  drainQuery,
  insertRun,
  finishRun,
  prevSessionCumUsd,
  computeRunCost,
  checkRunAccount,
  buildSdkToolGuard,
} from './sessions.ts';
import type { SdkQueryFactory, ResultLike, LoopDeps, RunCost } from './sessions.ts';
import { detectLimitSignal, canStartRun, canAutoResume, probeDelayMs, MAX_AUTO_RESUME_PROBES } from './limits.ts';
import { resolveModel } from './models.ts';
import { getSetting, getSettingNumber } from '../shared/settings.ts';
import { createCodexQueryFactory } from './providers/codex.ts';
import { createGeminiQueryFactory } from './providers/gemini.ts';
import { createAntigravityQueryFactory } from './providers/antigravity.ts';
import { storeRunMessage, markRunHot, mergeToolResultFile } from './run_messages.ts';
import { redact } from './redact.ts';
import { archiveEligibleRuns, transcriptQuota } from './archive.ts';
import {
  recordAssumption,
  answerDecisionLookup,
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
import {
  insertEvent,
  getGoal,
  setGoalStatus,
  spentTodayUsd,
  approvePlan,
  rejectPlan,
  buildSessionPrompt,
  defaultExecuteGit,
  defaultVerify,
  dispatchQueuedGoals,
  applyPendingControls,
  applyPendingFactoryControls,
  extractToolCalls,
  hasPendingStop,
  LATEST_SCHEMA_VERSION,
  CURRENT_SDK_VERSION,
  LOOP_NOT_CONFIGURED,
  MAX_GOAL_STEPS,
  MAX_TASK_ATTEMPTS,
  EVENT_DATA_MAX_BYTES,
  DEFAULT_DAEMON_POLL_MS,
  resolveDbPath,
  ensureUserEnv,
  checkSchemaVersion,
  collectDaemonKnownSecrets,
} from './core.ts';
import type { ToolCall, GoalRow, DaemonOptions } from './core.ts';

import { sessionAttachments } from './attachments.ts';

export interface RunSessionInput {
  goalId: number;
  taskId: number | null;
  role: SessionRole;
  factoryId: string;
  trigger: RunTrigger;
  prompt: string;
  cwd?: string;
  sessionId?: string;
  master?: boolean;
  skipGoalBudget?: boolean;
  toolResultFiles?: Array<{ toolUseId: string; content: string }>;
}

export type BlockedUnit =
  | 'account_rate_limit'
  | 'factory_daily_budget'
  | 'goal_budget'
  | 'interrupted'
  | 'transcript_quota'
  | 'concurrency';

export function isDeferredOutcome(outcome: RunSessionOutcome): boolean {
  return (
    outcome.blockedUnit === 'factory_daily_budget' ||
    outcome.blockedUnit === 'goal_budget' ||
    outcome.blockedUnit === 'interrupted' ||
    outcome.blockedUnit === 'transcript_quota' ||
    outcome.blockedUnit === 'concurrency'
  );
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
  blockedUnit: BlockedUnit | null;
  error?: string;
}

export const STOP_POLL_MS = 1000;
export const GOAL_BUDGET_REASON = '목표 예산에 닿았습니다';

function blockedOutcome(unit: BlockedUnit): RunSessionOutcome {
  return {
    runId: 0,
    sessionId: null,
    result: null,
    toolCalls: [],
    limited: false,
    accountOk: true,
    accountReason: 'ok',
    costUsd: null,
    quotaBlocked: unit === 'transcript_quota',
    concurrencyBlocked: unit === 'concurrency',
    blockedUnit: unit,
  };
}

export function goalBudget(db: DatabaseSync, goalId: number): { budgetUsd: number | null; spentUsd: number } {
  const row = db
    .prepare(
      `SELECT budget_usd, (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE goal_id = goals.id) AS spent
         FROM goals WHERE id = ?`,
    )
    .get(goalId) as { budget_usd: number | null; spent: number } | undefined;
  return { budgetUsd: row?.budget_usd ?? null, spentUsd: row?.spent ?? 0 };
}

function stopForGoalBudget(db: DatabaseSync, input: RunSessionInput): void {
  const { budgetUsd, spentUsd } = goalBudget(db, input.goalId);
  const goal = getGoal(db, input.goalId);
  if (!goal) return;
  const moved = setGoalStatus(db, goal, 'escalate', {
    reason: [
      `${GOAL_BUDGET_REASON} (사용 $${spentUsd.toFixed(2)} / 예산 $${(budgetUsd ?? 0).toFixed(2)}).`,
      '결정할 것: 목표 상세에서 예산을 올린 뒤 다시 시작할지, 취소할지입니다. 예산을 올리지 않고 다시 시작하면 같은 카드가 돌아옵니다.',
    ].join('\n'),
  });
  if (!moved.ok) return;
  insertEvent(db, {
    actorType: 'daemon',
    factoryId: input.factoryId,
    goalId: input.goalId,
    taskId: input.taskId,
    kind: 'limit',
    message: 'goal budget reached',
    data: { spent_usd: spentUsd, budget_usd: budgetUsd },
  });
}

export function estimateProviderCost(
  usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined,
  inputUsdPerMtok: number,
  outputUsdPerMtok: number,
): number | null {
  if (!usage) return null;
  const cached = usage.cacheReadTokens ?? 0;
  const fresh = Math.max(0, (usage.inputTokens ?? 0) - cached);
  return (
    (fresh * inputUsdPerMtok + cached * inputUsdPerMtok * 0.1 + (usage.outputTokens ?? 0) * outputUsdPerMtok) / 1_000_000
  );
}

function sessionProvider(db: DatabaseSync, sessionId: string): string | null {
  const row = db
    .prepare(`SELECT provider FROM runs WHERE session_id = ? ORDER BY id DESC LIMIT 1`)
    .get(sessionId) as { provider: string | null } | undefined;
  return row ? (row.provider ?? 'claude') : null;
}

function databasePath(db: DatabaseSync): string {
  const row = db.prepare('PRAGMA database_list').get() as { file: string } | undefined;
  return row?.file ?? '';
}

function runUsage(db: DatabaseSync, result: ResultLike | null, sessionId: string | null): ResultLike['modelUsage'] {
  const usage = result?.modelUsage;
  if (!usage || !result?.usage_is_cumulative || !sessionId) return usage;
  const before = db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
              COALESCE(SUM(cache_read_tokens), 0) AS cached
         FROM runs WHERE session_id = ? AND ended_at IS NOT NULL`,
    )
    .get(sessionId) as { input: number; output: number; cached: number };
  return {
    ...usage,
    inputTokens: Math.max(0, (usage.inputTokens ?? 0) - before.input),
    outputTokens: Math.max(0, (usage.outputTokens ?? 0) - before.output),
    cacheReadTokens: Math.max(0, (usage.cacheReadTokens ?? 0) - before.cached),
  };
}

function providerRunCost(db: DatabaseSync, result: ResultLike | null, sessionId: string | null): RunCost {
  const usage = runUsage(db, result, sessionId);
  return {
    ...computeRunCost(null, null),
    costUsd: estimateProviderCost(
      usage,
      getSettingNumber(db, 'other_input_usd_per_mtok', 3),
      getSettingNumber(db, 'other_output_usd_per_mtok', 15),
    ),
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.cacheReadTokens ?? null,
  };
}

export function stopRequested(db: DatabaseSync, goalId: number, statusAtStart: GoalStatus | undefined): boolean {
  if (hasPendingStop(db, goalId)) return true;
  const status = getGoal(db, goalId)?.status;
  return (status === 'cancelled' || status === 'paused') && status !== statusAtStart;
}

export async function runSession(
  db: DatabaseSync,
  deps: LoopDeps,
  input: RunSessionInput,
): Promise<RunSessionOutcome> {
  const factory = db
    .prepare(`SELECT daily_budget_usd FROM factories WHERE id = ?`)
    .get(input.factoryId) as { daily_budget_usd: number | null } | undefined;
  const spent = spentTodayUsd(db, input.factoryId);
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
      return blockedOutcome('transcript_quota');
    }
  }
  if (!canStartRun(spent, factory?.daily_budget_usd ?? null)) {
    insertEvent(db, {
      actorType: 'daemon',
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'limit',
      message: 'daily budget reached',
    });
    return blockedOutcome('factory_daily_budget');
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
    return blockedOutcome('concurrency');
  }
  if (hasPendingStop(db, input.goalId)) return blockedOutcome('interrupted');
  const budget = goalBudget(db, input.goalId);
  const goalLeft = budget.budgetUsd === null || input.skipGoalBudget ? null : budget.budgetUsd - budget.spentUsd;
  if (goalLeft !== null && goalLeft <= 0) {
    stopForGoalBudget(db, input);
    return blockedOutcome('goal_budget');
  }
  const factoryLeft = factory?.daily_budget_usd == null ? null : factory.daily_budget_usd - spent;
  const budgetsLeft = [goalLeft, factoryLeft].filter((left): left is number => left !== null);
  const maxBudgetUsd = budgetsLeft.length > 0 ? Math.min(...budgetsLeft) : undefined;
  const knownSecrets = deps.knownSecrets ?? [];
  const model = resolveModel(input.role, input.trigger, db);
  let provider = getSetting(db, 'provider_' + (input.master ? 'master' : input.role)) ?? 'claude';
  if (input.taskId) {
    const row = db.prepare(`SELECT contract FROM tasks WHERE id = ?`).get(input.taskId) as { contract: string | null } | undefined;
    if (row?.contract) {
      try {
        const contract = JSON.parse(row.contract) as { defaults?: string[] };
        for (const entry of contract.defaults ?? []) {
          const match = entry.match(/provider\s*[:=]\s*(claude|codex|gemini|antigravity)/i);
          if (match) provider = match[1].toLowerCase();
        }
      } catch {}
    }
  }
  if ((provider === 'gemini' || provider === 'antigravity') && (input.role === 'planner' || input.role === 'review')) {
    insertEvent(db, {
      actorType: 'daemon',
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'provider',
      message: `${provider} cannot submit plans or reviews, claude is used for ${input.role}`,
    });
    provider = 'claude';
  }
  const known = input.sessionId ? sessionProvider(db, input.sessionId) : null;
  const sessionId = (known ?? 'claude') === provider ? input.sessionId : undefined;
  const attachments = sessionAttachments(db, databasePath(db), input.goalId);
  const sessionPrompt = attachments.prompt ? `${input.prompt}\n\n${attachments.prompt}` : input.prompt;
  const runId = insertRun(db, {
    goalId: input.goalId,
    taskId: input.taskId,
    role: input.role,
    factoryId: input.factoryId,
    trigger: input.trigger,
    sessionId: sessionId ?? null,
    model,
    provider,
    sdkVersion: CURRENT_SDK_VERSION,
    prompt: redact(sessionPrompt, knownSecrets).text,
  });
  const cwd = input.cwd ?? deps.repoRoot;
  const guard = buildSdkToolGuard(cwd, attachments.dir);
  const stopper = new AbortController();
  let handle: ReturnType<SdkQueryFactory['query']>;
  try {
    const factory = provider === 'codex' ? createCodexQueryFactory() : provider === 'gemini' ? createGeminiQueryFactory() : provider === 'antigravity' ? createAntigravityQueryFactory() : deps.sdk;
    handle = factory.query({
      prompt: sessionPrompt,
      ...(attachments.dir ? { attachmentDir: attachments.dir, attachmentFiles: attachments.files } : {}),
      sessionId,
      model,
      cwd,
      allowedTools: guard.allowedTools,
      canUseTool: guard.canUseTool,
      maxBudgetUsd,
      factoryContext: { dbPath: databasePath(db), goalId: input.goalId },
      readOnly: input.role === 'planner',
      lookupDecisions: (topic) => redact(answerDecisionLookup(db, input.goalId, topic), knownSecrets).text,
      signal: stopper.signal,
    });
    const info = await handle.accountInfo();
    const account = provider === 'claude' ? checkRunAccount(info, {
      email: deps.expectedAccount.email,
      orgName: deps.expectedAccount.orgName,
    }) : { ok: true, reason: 'provider' };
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
        blockedUnit: null,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'sdk call failed';
    finishRun(db, runId, {
      sessionId: null,
      claudeAccountId: null,
      accountVerified: false,
      cost: computeRunCost(null, null),
      result: null,
    });
    markRunHot(db, runId);
    insertEvent(db, {
      actorType: 'daemon',
      runId,
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'error',
      message: `sdk session failed: ${message}`,
    });
    return {
      runId,
      sessionId: null,
      result: null,
      toolCalls: [],
      limited: false,
      accountOk: true,
      accountReason: 'ok',
      costUsd: null,
      quotaBlocked: false,
      concurrencyBlocked: false,
      blockedUnit: null,
      error: message,
    };
  }
  let limited = false;
  const toolCalls: ToolCall[] = [];
  let seq = 0;
  const statusAtStart = getGoal(db, input.goalId)?.status;
  const stopTimer = setInterval(() => {
    if (stopRequested(db, input.goalId, statusAtStart)) stopper.abort();
  }, STOP_POLL_MS);
  const outcome = await drainQuery(handle, (message) => {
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
  }, stopper.signal).finally(() => clearInterval(stopTimer));
  const interrupted = stopper.signal.aborted;
  const budgetStopped = maxBudgetUsd !== undefined && outcome.result?.subtype === 'error_max_budget_usd';
  const sessionError = interrupted || budgetStopped
    ? null
    : outcome.error
    ? outcome.error instanceof Error
      ? outcome.error.message
      : String(outcome.error)
    : outcome.result?.is_error
      ? `result reported is_error (${outcome.result.subtype ?? 'unknown'})`
      : null;
  if (sessionError) {
    insertEvent(db, {
      actorType: 'daemon',
      runId,
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'error',
      message: `session failed: ${sessionError}`,
    });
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
        const repoId = scope === 'repo' ? (repo?.repo_id ?? null) : null;
        const duplicate = db
          .prepare(
            `SELECT id FROM knowledge
              WHERE scope = ? AND repo_id IS ? AND title = ? AND status IN ('proposed', 'approved')
              LIMIT 1`,
          )
          .get(scope, repoId, title) as { id: number } | undefined;
        if (!duplicate) {
          db.prepare(
            `INSERT INTO knowledge (scope, repo_id, title, body, status, proposed_run_id, source_goal_id)
             VALUES (?, ?, ?, ?, 'proposed', ?, ?)`,
          ).run(scope, repoId, title, body, runId, input.goalId);
        }
      }
    }
  }
  for (const file of input.toolResultFiles ?? []) {
    mergeToolResultFile(db, runId, seq, { toolUseId: file.toolUseId, content: file.content }, knownSecrets);
    seq += 1;
  }
  const prev = outcome.sessionId ? prevSessionCumUsd(db, outcome.sessionId) : null;
  const cost = provider === 'claude' ? computeRunCost(outcome.result, prev) : providerRunCost(db, outcome.result, outcome.sessionId);
  finishRun(db, runId, {
    sessionId: outcome.sessionId,
    claudeAccountId: deps.expectedAccount.claudeAccountId,
    accountVerified: true,
    cost,
    result: interrupted ? { ...outcome.result, subtype: 'interrupted', is_error: false } : outcome.result,
  });
  markRunHot(db, runId);
  let blockedUnit: BlockedUnit | null = limited ? 'account_rate_limit' : null;
  if (interrupted) {
    blockedUnit = 'interrupted';
    insertEvent(db, {
      actorType: 'daemon',
      runId,
      factoryId: input.factoryId,
      goalId: input.goalId,
      taskId: input.taskId,
      kind: 'interrupt',
      message: `session stopped by owner control: ${input.role}`,
    });
  } else if (budgetStopped) {
    const goalFirst = goalLeft !== null && (factoryLeft === null || goalLeft <= factoryLeft);
    blockedUnit = goalFirst ? 'goal_budget' : 'factory_daily_budget';
    if (goalFirst) stopForGoalBudget(db, input);
  }
  return {
    runId,
    sessionId: outcome.sessionId,
    result: outcome.result,
    toolCalls,
    limited: limited && !interrupted,
    accountOk: true,
    accountReason: 'ok',
    costUsd: cost.costUsd,
    quotaBlocked: false,
    concurrencyBlocked: false,
    blockedUnit,
    error: sessionError ?? undefined,
  };
}
