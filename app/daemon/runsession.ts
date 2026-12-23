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
import type { SdkQueryFactory, ResultLike, LoopDeps } from './sessions.ts';
import { detectLimitSignal, canStartRun, canAutoResume, probeDelayMs, MAX_AUTO_RESUME_PROBES } from './limits.ts';
import { resolveModel } from './models.ts';
import { getSetting } from '../shared/settings.ts';
import { createCodexQueryFactory } from './providers/codex.ts';
import { createGeminiQueryFactory } from './providers/gemini.ts';
import { createAntigravityQueryFactory } from './providers/antigravity.ts';
import { storeRunMessage, markRunHot, mergeToolResultFile } from './run_messages.ts';
import { redact } from './redact.ts';
import { archiveEligibleRuns, transcriptQuota } from './archive.ts';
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

export type BlockedUnit =
  | 'account_rate_limit'
  | 'factory_daily_budget'
  | 'transcript_quota'
  | 'concurrency';

export function isDeferredOutcome(outcome: RunSessionOutcome): boolean {
  return (
    outcome.blockedUnit === 'factory_daily_budget' ||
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
        blockedUnit: 'transcript_quota',
      };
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
      concurrencyBlocked: false,
      blockedUnit: 'factory_daily_budget',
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
      blockedUnit: 'concurrency',
    };
  }
  const knownSecrets = deps.knownSecrets ?? [];
  const model = resolveModel(input.role, input.trigger, db);
  let provider = getSetting(db, 'provider_' + input.role) ?? 'claude';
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
  const runId = insertRun(db, {
    goalId: input.goalId,
    taskId: input.taskId,
    role: input.role,
    factoryId: input.factoryId,
    trigger: input.trigger,
    sessionId: input.sessionId ?? null,
    model,
    provider,
    sdkVersion: CURRENT_SDK_VERSION,
    prompt: redact(input.prompt, knownSecrets).text,
  });
  const cwd = input.cwd ?? deps.repoRoot;
  const guard = buildSdkToolGuard(cwd);
  let handle: ReturnType<SdkQueryFactory['query']>;
  try {
    const factory = provider === 'codex' ? createCodexQueryFactory() : provider === 'gemini' ? createGeminiQueryFactory() : provider === 'antigravity' ? createAntigravityQueryFactory() : deps.sdk;
    handle = factory.query({
      prompt: input.prompt,
      sessionId: input.sessionId,
      model,
      cwd,
      allowedTools: guard.allowedTools,
      canUseTool: guard.canUseTool,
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
  });
  const sessionError = outcome.error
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
    blockedUnit: limited ? 'account_rate_limit' : null,
    error: sessionError ?? undefined,
  };
}
