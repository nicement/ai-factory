import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountInfo } from '../shared/account.ts';
import { verifyAccountInfo } from '../shared/account.ts';
import type { CostSource, RunTrigger, SessionRole } from '../shared/types.ts';
import { DENIED_READ_PATTERNS } from './redact.ts';

export const SDK_ALLOWED_TOOLS: readonly string[] = [
  'Read',
  'Write',
  'Edit',
  'Bash',
  'Glob',
  'Grep',
  'Task',
  'TodoWrite',
  'submit_plan',
  'submit_review',
  'record_assumption',
  'block',
  'propose_knowledge',
  'lookup_decisions',
  'resolve_blocks',
  'escalate_to_human',
  'master_decision',
  'report_progress',
  'attach_artifact',
  'mcp__factory__submit_plan',
  'mcp__factory__submit_review',
  'mcp__factory__record_assumption',
  'mcp__factory__block',
  'mcp__factory__propose_knowledge',
  'mcp__factory__lookup_decisions',
  'mcp__factory__resolve_blocks',
  'mcp__factory__escalate_to_human',
  'mcp__factory__master_decision',
  'mcp__factory__report_progress',
  'mcp__factory__attach_artifact',
];

export type CanUseToolResult =
  | { behavior: 'allow' }
  | { behavior: 'deny'; message: string };

export type CanUseTool = (
  toolName: string,
  input: unknown,
) => CanUseToolResult | Promise<CanUseToolResult>;

export interface SdkToolGuard {
  allowedTools: readonly string[];
  canUseTool: CanUseTool;
}

function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

function toolCallTarget(toolName: string, input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as Record<string, unknown>;
  if (toolName === 'Bash') {
    return typeof record['command'] === 'string' ? (record['command'] as string) : null;
  }
  for (const key of ['file_path', 'pattern', 'path']) {
    if (typeof record[key] === 'string') return record[key] as string;
  }
  return null;
}

function deniedPatternMatches(pattern: string, toolName: string, target: string): boolean {
  const open = pattern.indexOf('(');
  const close = pattern.lastIndexOf(')');
  if (open === -1 || close === -1) return false;
  if (pattern.slice(0, open) !== toolName) return false;
  const inner = pattern.slice(open + 1, close);
  if (toolName === 'Bash') {
    if (inner.endsWith(':*')) return target.startsWith(inner.slice(0, -2));
    return target === inner;
  }
  return globToRegExp(inner).test(target);
}

export function isDeniedToolCall(
  toolName: string,
  input: unknown,
  worktree?: string,
): boolean {
  const target = toolCallTarget(toolName, input);
  if (target !== null) {
    for (const pattern of DENIED_READ_PATTERNS) {
      if (deniedPatternMatches(pattern, toolName, target)) return true;
    }
  }
  if (worktree && target !== null && toolName !== 'Bash') {
    if (path.isAbsolute(target)) {
      const base = path.resolve(worktree);
      const resolved = path.resolve(target);
      if (resolved !== base && !resolved.startsWith(base + path.sep)) return true;
    }
  }
  return false;
}

export function buildSdkToolGuard(worktree?: string): SdkToolGuard {
  return {
    allowedTools: SDK_ALLOWED_TOOLS,
    canUseTool: (toolName, input) => {
      if (!SDK_ALLOWED_TOOLS.includes(toolName)) {
        return { behavior: 'deny', message: `tool not allowed: ${toolName}` };
      }
      if (isDeniedToolCall(toolName, input, worktree)) {
        return { behavior: 'deny', message: `tool call denied by factory policy: ${toolName}` };
      }
      return { behavior: 'allow' };
    },
  };
}

export interface ModelUsageLike {
  costUSD?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thinkingTokens?: number;
}

export interface ResultLike {
  subtype?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  modelUsage?: ModelUsageLike;

  model_usage_since_last_result?: ModelUsageLike;
  terminal_reason?: string;
  result?: string;
  session_id?: string;
  num_turns?: number;
  permission_denials?: unknown;
  subagent_stats?: unknown;
}

export interface RunCost {

  costUsd: number | null;
  source: CostSource;

  sessionCumUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  thinkingTokens: number | null;
}

export function computeRunCost(
  result: ResultLike | null,
  prevSessionCumUsd: number | null,
): RunCost {
  const empty: RunCost = {
    costUsd: null,
    source: 'unknown',
    sessionCumUsd: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    thinkingTokens: null,
  };
  if (!result) return empty;
  const cum = typeof result.total_cost_usd === 'number' ? result.total_cost_usd : null;

  const since = result.model_usage_since_last_result;
  if (since && typeof since.costUSD === 'number') {
    return {
      costUsd: since.costUSD,
      source: 'since_last',
      sessionCumUsd: cum,
      inputTokens: since.inputTokens ?? null,
      outputTokens: since.outputTokens ?? null,
      cacheReadTokens: since.cacheReadTokens ?? null,
      cacheWriteTokens: since.cacheWriteTokens ?? null,
      thinkingTokens: since.thinkingTokens ?? null,
    };
  }
  if (cum === null) return { ...empty, sessionCumUsd: null };
  if (prevSessionCumUsd === null) {

    const usage = result.modelUsage;
    return {
      costUsd: cum,
      source: 'first',
      sessionCumUsd: cum,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      cacheReadTokens: usage?.cacheReadTokens ?? null,
      cacheWriteTokens: usage?.cacheWriteTokens ?? null,
      thinkingTokens: usage?.thinkingTokens ?? null,
    };
  }

  return {
    ...empty,
    costUsd: Math.max(0, cum - prevSessionCumUsd),
    source: 'delta',
    sessionCumUsd: cum,
  };
}

export interface QueryHandle {
  accountInfo(): Promise<AccountInfo>;
  [Symbol.asyncIterator](): AsyncIterator<unknown>;
}

export interface QueryRequest {
  prompt: string;
  sessionId?: string;
  maxBudgetUsd?: number;
  model?: string;
  cwd?: string;
  allowedTools?: readonly string[];
  canUseTool?: CanUseTool;
}

export interface SdkQueryFactory {
  query(request: QueryRequest): QueryHandle;
}

export interface LoopDeps {
  sdk: SdkQueryFactory;
  repoRoot: string;
  workRoot: string;
  transcriptsDir?: string;
  viewPr?: (target: string, repo?: string) => string;
  expectedAccount: { email: string; orgName: string; claudeAccountId: number };
  approvePlan?: (goalId: number, planId: number) => boolean;
  executeGit?: (argv: string[]) => void;
  gitOutput?: (argv: string[]) => string;
  verify?: (cmd: string, cwd: string) => boolean;
  knownSecrets?: ReadonlyArray<{ name: string; value: string }>;
}

export interface RunOutcome {
  sessionId: string | null;
  result: ResultLike | null;
  messages: unknown[];

  error?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function drainQuery(
  handle: QueryHandle,
  onMessage?: (message: unknown) => void,
): Promise<RunOutcome> {
  const messages: unknown[] = [];
  let sessionId: string | null = null;
  let result: ResultLike | null = null;
  try {
    for await (const message of handle) {
      messages.push(message);
      if (onMessage) onMessage(message);
      if (!isRecord(message)) continue;
      if (message['type'] === 'system' && message['subtype'] === 'init') {
        if (typeof message['session_id'] === 'string') sessionId = message['session_id'];
      }
      if (message['type'] === 'result') {
        result = message as unknown as ResultLike;
        if (typeof message['session_id'] === 'string') sessionId = message['session_id'];
      }
    }
  } catch (err) {
    return { sessionId, result, messages, error: err };
  }
  return { sessionId, result, messages };
}

export function checkRunAccount(
  info: AccountInfo,
  expected: { email: string; orgName: string },
): { ok: boolean; reason: string } {
  return verifyAccountInfo(info, expected);
}

export interface NewRunInput {
  goalId: number;
  taskId: number | null;
  role: SessionRole;
  factoryId: string;
  trigger: RunTrigger;
  sessionId?: string | null;
  model?: string;
  provider?: string;
  sdkVersion?: string;
  cliVersion?: string;
  prompt?: string;
}

function ensureSessionRow(db: DatabaseSync, runId: number, sessionId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO sessions (id, goal_id, task_id, role, factory_id)
     SELECT ?, goal_id, task_id, role, factory_id FROM runs WHERE id = ?`,
  ).run(sessionId, runId);
}

export function insertRun(db: DatabaseSync, input: NewRunInput): number {
  const previous = input.taskId
    ? (db.prepare(`SELECT id, attempt_no FROM runs WHERE task_id = ? AND role = ? ORDER BY id DESC LIMIT 1`).get(input.taskId, input.role) as { id: number; attempt_no: number } | undefined)
    : undefined;
  const row = db
    .prepare(
      `INSERT INTO runs (session_id, goal_id, task_id, role, factory_id, trigger, model, provider, sdk_version, cli_version, prompt, retry_of_run_id, attempt_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.sessionId ?? null,
      input.goalId,
      input.taskId,
      input.role,
      input.factoryId,
      input.trigger,
      input.model ?? null,
      input.provider ?? 'claude',
      input.sdkVersion ?? null,
      input.cliVersion ?? null,
      input.prompt ?? null,
      previous?.id ?? null,
      (previous?.attempt_no ?? 0) + 1,
    );
  const runId = Number(row.lastInsertRowid);
  if (input.sessionId) ensureSessionRow(db, runId, input.sessionId);
  return runId;
}

export interface FinishRunInput {
  sessionId?: string | null;
  claudeAccountId?: number | null;
  accountVerified: boolean;
  cost: RunCost;
  result: ResultLike | null;
}

export function finishRun(db: DatabaseSync, runId: number, input: FinishRunInput): void {
  if (input.sessionId) ensureSessionRow(db, runId, input.sessionId);
  db.prepare(
    `UPDATE runs SET
       session_id = COALESCE(?, session_id),
       claude_account_id = ?,
       account_verified = ?,
       cost_usd = ?, cost_source = ?, session_cost_cum_usd = ?,
       input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
       cache_write_tokens = ?, thinking_tokens = ?,
       model_usage = ?,
       result_subtype = ?, result_is_error = ?, terminal_reason = ?,
       num_turns = ?, ended_at = datetime('now')
     WHERE id = ?`,
  ).run(
    input.sessionId ?? null,
    input.claudeAccountId ?? null,
    input.accountVerified ? 1 : 0,
    input.cost.costUsd,
    input.cost.source,
    input.cost.sessionCumUsd,
    input.cost.inputTokens,
    input.cost.outputTokens,
    input.cost.cacheReadTokens,
    input.cost.cacheWriteTokens,
    input.cost.thinkingTokens,
    input.result?.modelUsage ? JSON.stringify(input.result.modelUsage) : null,
    input.result?.subtype ?? null,
    input.result ? (input.result.is_error ? 1 : 0) : null,
    input.result?.terminal_reason ?? null,
    input.result?.num_turns ?? null,
    runId,
  );
}

export function prevSessionCumUsd(db: DatabaseSync, sessionId: string): number | null {
  const row = db
    .prepare(
      `SELECT session_cost_cum_usd AS v FROM runs
        WHERE session_id = ? AND session_cost_cum_usd IS NOT NULL
        ORDER BY id DESC LIMIT 1`,
    )
    .get(sessionId) as { v: number | null } | undefined;
  return row?.v ?? null;
}
