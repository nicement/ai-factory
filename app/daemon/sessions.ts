import fs from 'node:fs';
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

export function globToRegExp(glob: string): RegExp {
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

const FILE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep']);

const DENIED_PATHS: readonly RegExp[] = DENIED_READ_PATTERNS.filter(
  (pattern) => pattern.startsWith('Read(') && !pattern.startsWith('Read(/'),
).map((pattern) => globToRegExp(pattern.slice('Read('.length, -1)));

const ALWAYS_DENIED_WORD = /(?:^|\/)(?:\.env(?:\.[^/]*)?|id_rsa[^/]*|\.credentials\.json|[^/]+\.pem)$/;

function isDeniedPath(target: string): boolean {
  const normalized = target.split(path.sep).join('/');
  return DENIED_PATHS.some((pattern) => pattern.test(normalized));
}

function realPath(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isDeniedFileTarget(target: string, worktree?: string): boolean {
  if (!worktree) return isDeniedPath(target);
  if (target.startsWith('~')) return true;
  const base = realPath(worktree);
  const resolved = path.resolve(worktree, target);
  const relative = path.relative(base, realPath(resolved));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return true;
  return isDeniedPath(relative) || isDeniedPath(path.relative(path.resolve(worktree), resolved));
}

function shellSegments(command: string): string[][] {
  const segments: string[][] = [];
  for (const part of command.split(/[;|&\n(){}`]+/)) {
    const words = part.split(/[\s"'<>=]+/).filter((word) => word.length > 0);
    if (words.length > 0) segments.push(words);
  }
  return segments;
}

function isGitPush(words: string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    if (path.basename(words[i] as string) !== 'git') continue;
    let next = i + 1;
    while (next < words.length && (words[next] as string).startsWith('-')) {
      next += words[next] === '-C' || words[next] === '-c' ? 2 : 1;
    }
    if (words[next] === 'push') return true;
  }
  return false;
}

function isDeniedCommand(command: string, worktree?: string): boolean {
  return shellSegments(command).some((words) => {
    const head = path.basename(words[0] as string);
    if (head === 'env' || head === 'printenv' || head === 'gh') return true;
    if (isGitPush(words)) return true;
    return words.some((word) => {
      if (ALWAYS_DENIED_WORD.test(word)) return true;
      return isDeniedPath(word) && fs.existsSync(path.resolve(worktree ?? '.', word));
    });
  });
}

export function isDeniedToolCall(
  toolName: string,
  input: unknown,
  worktree?: string,
): boolean {
  const record = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const text = (key: string): string | null =>
    typeof record[key] === 'string' ? (record[key] as string) : null;
  if (toolName === 'Bash') {
    const command = text('command');
    return command !== null && isDeniedCommand(command, worktree);
  }
  if (!FILE_TOOLS.has(toolName)) return false;
  const root = text('path');
  const targets = [text('file_path'), root];
  if (toolName === 'Glob') {
    const pattern = text('pattern');
    targets.push(pattern === null ? null : path.resolve(worktree ?? '.', root ?? '.', pattern));
  }
  if (toolName === 'Grep') {
    const glob = text('glob');
    if (glob !== null && isDeniedPath(glob)) return true;
  }
  return targets.some((target) => target !== null && isDeniedFileTarget(target, worktree));
}

function isAttachmentRead(toolName: string, input: unknown, attachmentDir: string): boolean {
  const target = toolName === 'Read' ? (input as { file_path?: unknown } | null)?.file_path : undefined;
  if (typeof target !== 'string' || !path.isAbsolute(target) || isDeniedPath(target)) return false;
  return path.dirname(realPath(target)) === realPath(attachmentDir);
}

export function buildSdkToolGuard(worktree?: string, attachmentDir?: string | null): SdkToolGuard {
  return {
    allowedTools: SDK_ALLOWED_TOOLS,
    canUseTool: (toolName, input) => {
      if (!SDK_ALLOWED_TOOLS.includes(toolName)) {
        return { behavior: 'deny', message: `tool not allowed: ${toolName}` };
      }
      if (attachmentDir && isAttachmentRead(toolName, input, attachmentDir)) return { behavior: 'allow' };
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

  usage_is_cumulative?: boolean;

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

export interface FactoryContext {
  dbPath: string;
  goalId: number;
}

export interface QueryRequest {
  prompt: string;
  sessionId?: string;
  maxBudgetUsd?: number;
  lookupDecisions?: (topic?: string) => string;
  factoryContext?: FactoryContext;
  readOnly?: boolean;
  signal?: AbortSignal;
  model?: string;
  cwd?: string;
  allowedTools?: readonly string[];
  canUseTool?: CanUseTool;
  attachmentDir?: string;
  attachmentFiles?: readonly string[];
}

export interface SdkQueryFactory {
  query(request: QueryRequest): QueryHandle;
}

export interface LoopDeps {
  sdk: SdkQueryFactory;
  repoRoot: string;
  workRoot: string;
  transcriptsDir?: string;
  previewsDir?: string;
  viewPr?: (target: string, repo?: string) => string | Promise<string>;
  checkLog?: (repo: string, jobId: string) => string | Promise<string>;
  expectedAccount: { email: string; orgName: string; claudeAccountId: number };
  approvePlan?: (goalId: number, planId: number) => boolean;
  executeGit?: (argv: string[]) => void;
  gitOutput?: (argv: string[]) => string;
  verify?: (cmd: string, cwd: string, signal?: AbortSignal) => boolean | Promise<boolean>;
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

async function* untilAborted(handle: QueryHandle, signal?: AbortSignal): AsyncGenerator<unknown> {
  const iterator = handle[Symbol.asyncIterator]();
  if (!signal) {
    yield* { [Symbol.asyncIterator]: () => iterator };
    return;
  }
  let onAbort = (): void => {};
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (;;) {
      const pending = iterator.next();
      pending.catch(() => {});
      const next = await Promise.race([pending, aborted]);
      if (next === null || next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function drainQuery(
  handle: QueryHandle,
  onMessage?: (message: unknown) => void,
  signal?: AbortSignal,
): Promise<RunOutcome> {
  const messages: unknown[] = [];
  let sessionId: string | null = null;
  let result: ResultLike | null = null;
  try {
    for await (const message of untilAborted(handle, signal)) {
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
