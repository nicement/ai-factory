import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, getSchemaVersion, withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL, applyPendingMigrations } from '../shared/db.ts';
import { transition, dependenciesDone, MAX_FIX_ROUNDS } from './machine.ts';
import type { TransitionResult } from './machine.ts';
import type { GoalStatus, TaskStatus, SessionRole, RunTrigger } from '../shared/types.ts';
import { dispatch } from './dispatcher.ts';
import type { FactoryLoad } from './dispatcher.ts';
import { collectKnownSecrets } from './redact.ts';
import { loadOAuthTokenFile } from './launchd.ts';
import {
  parseVerifyCommand,
  VERIFY_TIMEOUT_MS,
} from './tools.ts';
import {
  validatePlanSubmission,
  normalizePlanTasks,
  validateBranchForPush,
  checkOnePrPerGoal,
  validateReviewSubmission,
} from './tools.ts';
import type { PlanSubmissionDraft } from './tools.ts';
import {
  ensureFactories,
  enabledFactoryIds,
  canStartRunAccountWide,
  canStartRunInFactory,
  knowledgePrompt,
} from './expansion.ts';

export const LATEST_SCHEMA_VERSION = 17;
export const CURRENT_SDK_VERSION = '0.3.337';
export const LOOP_NOT_CONFIGURED = 'not_configured';
export const MAX_GOAL_STEPS = 12;
export const MAX_TASK_ATTEMPTS = 2;
export const EVENT_DATA_MAX_BYTES = 4096;
export const DEFAULT_DAEMON_POLL_MS = 30000;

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
  master_session_id: string | null;
  version: number;
}

export function defaultExecuteGit(argv: string[]): void {
  execFileSync(argv[0], argv.slice(1), { stdio: 'pipe' });
}

export function defaultGitOutput(argv: string[]): string {
  return execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8' });
}

export function scrubbedVerifyEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (
      key.startsWith('CLAUDE_CODE_OAUTH_TOKEN') ||
      key === 'GH_TOKEN' ||
      key.startsWith('GH_TOKEN_') ||
      key === 'GITHUB_TOKEN' ||
      key === 'ANTHROPIC_API_KEY' ||
      key === 'FACTORY_OPERATOR_TOKEN'
    ) {
      delete out[key];
    }
  }
  return out;
}

const execFileAsync = promisify(execFile);
const VERIFY_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

export async function ensureWorktreeDeps(cwd: string, signal?: AbortSignal): Promise<void> {
  try {
    if (!fs.existsSync(path.join(cwd, 'package.json'))) return;
    if (fs.existsSync(path.join(cwd, 'node_modules'))) return;
    const hasLock = fs.existsSync(path.join(cwd, 'package-lock.json'));
    const argv = hasLock ? ['ci', '--no-audit', '--no-fund'] : ['install', '--no-audit', '--no-fund'];
    console.log(`verify: installing dependencies in ${cwd} (npm ${argv[0]})`);
    await execFileAsync('npm', argv, {
      cwd,
      timeout: 600000,
      env: scrubbedVerifyEnv() as NodeJS.ProcessEnv,
      maxBuffer: VERIFY_OUTPUT_MAX_BYTES,
      signal,
    });
  } catch (err) {
    console.log(`verify: dependency install failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runVerifyCommand(
  cmd: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; exitCode: number | null; argv: string[] }> {
  await ensureWorktreeDeps(cwd, signal);
  const parsed = parseVerifyCommand(cmd);
  if (!parsed.ok) {
    console.log(`verify rejected: ${cmd} (${parsed.reason})`);
    return { ok: false, exitCode: null, argv: [] };
  }
  try {
    const running = execFileAsync(parsed.argv[0] as string, parsed.argv.slice(1), {
      cwd,
      timeout: VERIFY_TIMEOUT_MS,
      env: scrubbedVerifyEnv() as NodeJS.ProcessEnv,
      maxBuffer: VERIFY_OUTPUT_MAX_BYTES,
      signal,
    });
    running.child.stdin?.end();
    await running;
    console.log(`verify: ${parsed.argv.join(' ')} exit=0`);
    return { ok: true, exitCode: 0, argv: parsed.argv };
  } catch (err) {
    const status =
      typeof err === 'object' && err !== null && 'code' in err
        ? (err as { code: unknown }).code
        : null;
    const exitCode = typeof status === 'number' ? status : null;
    console.log(`verify: ${parsed.argv.join(' ')} exit=${exitCode ?? 'signal/timeout'}`);
    return { ok: false, exitCode, argv: parsed.argv };
  }
}

export async function defaultVerify(cmd: string, cwd: string, signal?: AbortSignal): Promise<boolean> {
  return (await runVerifyCommand(cmd, cwd, signal)).ok;
}

export function restartInstructionPrompt(db: DatabaseSync, goalId: number): string {
  const row = db
    .prepare(
      `SELECT answer FROM human_requests
        WHERE goal_id = ? AND kind = 'question' AND status = 'answered'
          AND answer IS NOT NULL AND TRIM(answer) != ''
        ORDER BY id DESC LIMIT 1`,
    )
    .get(goalId) as { answer: string } | undefined;
  const answer = row?.answer.trim() ?? '';
  const comment = db
    .prepare(`SELECT body FROM goal_comments WHERE goal_id = ? AND author = 'human' ORDER BY id DESC LIMIT 1`)
    .get(goalId) as { body: string } | undefined;
  const steering = comment?.body.trim() ?? '';
  const rejected = db
    .prepare(`SELECT status, decided_note FROM plans WHERE goal_id = ? ORDER BY version DESC LIMIT 1`)
    .get(goalId) as { status: string; decided_note: string | null } | undefined;
  const rejection = rejected?.status === 'rejected' ? (rejected.decided_note?.trim() ?? '') : '';
  const parts: string[] = [];
  if (rejection) parts.push(`The owner rejected the last plan and wants this changed: ${rejection}`);
  if (answer && answer !== '다시 시작' && answer !== 'merged') parts.push(answer);
  if (steering) parts.push(`Owner steering comment (may have been left while paused; apply it from now on): ${steering}`);
  if (!parts.length) return '';
  return ['Latest instruction from the owner or master session. Follow it in this session:', ...parts].join('\n');
}

export function buildSessionPrompt(
  role: string,
  goal: GoalRow,
  knowledge: string,
  restartInstruction = '',
  history = '',
  globalRules = '',
  modelStrengths = '',
  agentAddSteps = true,
): string {
  const lines = [
    `${role} goal ${goal.id}: ${goal.title}`,
    '',
    'Goal body:',
    goal.body,
  ];
  if (restartInstruction) lines.push('', restartInstruction);
  if (role === 'Plan') {
    lines.push(
      '',
      'You are the master session for this goal. You coordinate the work: submit a plan that splits it into tasks that subagent sessions can complete independently, with clear contracts and no hidden dependencies. The daemon runs each task as its own subagent session after the owner approves the plan. Inspect the repository in the current directory, then submit the plan by calling the submit_plan tool. Do not implement anything yourself. ' +
        (agentAddSteps
          ? 'Stages are not fixed: judge from the goal and history which steps are needed, including extra verification or security steps, and express them as tasks.'
          : 'Plan only the steps the goal asks for. Do not add extra verification or security tasks on your own.') +
        ' Prefer E2E execution checks and property-based tests where they fit; do not rely on unit tests alone.',
      'submit_plan input: { deliverable: "code" | "report", summary, decisions: [{topic, choice, rationale}], tasks: [{key, kind: "implement" | "verify", title, depends_on: [], contract: {spec, acceptance, scope_in, scope_out, owned_paths, defaults, verify_cmd, topics}}] }.',
      'Set deliverable to "report" when the goal only asks to investigate, analyze, audit, or report findings and does not ask to change code. Report tasks write markdown report files only, owned_paths are those report files, and scope_out excludes code changes. A report goal ends in the dashboard without push or PR. Otherwise set deliverable to "code".',
      'An explicit instruction such as "PR 만들지 마", "계획만", "파악만", or "코드 수정하지 마" always means deliverable "report", even when the report describes an improvement plan. Never reinterpret it as fixing code locally without a PR.',
      'Every contract field is required: spec, acceptance, scope_in, scope_out, owned_paths, defaults, verify_cmd, topics. Do not leave any empty.',
      'verify_cmd must be a single command that fails when the work is wrong, with no shell metacharacters. For code: npm test, npm run typecheck, pnpm test, node --test FILE, or grep PATTERN FILE. For a report: grep PATTERN FILE, ls FILE, or cat FILE. ls, cat, git status, git diff, and git log are rejected for code.',
      'owned_paths lists every file or directory the task may change, including tests. The daemon compares the changed files with it and stops the task when a file is outside. Verify tasks run after all implement tasks, so no implement task may depend on one.',
      'Record reversible assumptions with record_assumption instead of asking questions.',
    );
  }
  if (role === 'Review') {
    lines.push(
      '',
      'You are the reviewer. This review is pinned to the current HEAD commit; record it with git rev-parse HEAD and judge only that commit. Inspect the current state, then submit the verdict by calling the submit_review tool: { verdict: "pass" | "changes", findings: [{summary}], assumptions: [{decision_id, verdict: "accepted" | "rejected", reason}] }.',
    );
  }
  if (role === 'implement' || role === 'fix') {
    lines.push('', 'Implement the task in the current directory. When done, commit your changes with git add and git commit. Do not leave uncommitted changes.');
  }
  if (globalRules) lines.push('', 'Global rules set by the owner. Follow them:', globalRules);
  if (role === 'Plan' && modelStrengths) lines.push('', 'Connected providers and model strengths set by the owner. When a task fits a model strength, put an entry like "provider: codex" in the task contract defaults with the reason; the daemon will run that task on that provider:', modelStrengths);
  if (history) lines.push('', history);
  if (knowledge) lines.push('', knowledge);
  return lines.join('\n');
}

export function recordGoalMessage(
  db: DatabaseSync,
  input: {
    goalId: number;
    author: 'human' | 'master' | 'agent' | 'system';
    kind?: string;
    body: string;
    taskId?: number | null;
    runId?: number | null;
  },
): void {
  try {
    db.prepare(
      `INSERT INTO goal_messages (goal_id, author, kind, body, task_id, run_id) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(input.goalId, input.author, input.kind ?? 'message', input.body, input.taskId ?? null, input.runId ?? null);
  } catch {
    return;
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
  let dataJson: string | null = null;
  if (input.data !== undefined) {
    const text = JSON.stringify(input.data);
    dataJson =
      text.length > EVENT_DATA_MAX_BYTES
        ? text.slice(0, EVENT_DATA_MAX_BYTES)
        : text;
  }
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
      dataJson,
    );
  return Number(row.lastInsertRowid);
}

export function getGoal(db: DatabaseSync, goalId: number): GoalRow | null {
  const row = db
    .prepare(
      `SELECT id, factory_id, repo_id, title, body, priority, status, budget_usd, fix_rounds, created_by, master_session_id, version
       FROM goals WHERE id = ?`,
    )
    .get(goalId) as GoalRow | undefined;
  return row ?? null;
}


export function waitingHumanPrompt(db: DatabaseSync, goalId: number): string {
  const goal = db
    .prepare(`SELECT title, body FROM goals WHERE id = ?`)
    .get(goalId) as { title: string; body: string } | undefined;
  const error = db
    .prepare(
      `SELECT message, ts FROM events WHERE goal_id = ? AND kind = 'error' ORDER BY id DESC LIMIT 1`,
    )
    .get(goalId) as { message: string; ts: string } | undefined;
  const lines: string[] = [];
  if (goal) lines.push(`목표: ${goal.title}`, goal.body, '');
  const message = error?.message ?? '';
  if (message.includes('without submit_plan')) {
    lines.push(
      '플래너가 계획을 제출하지 못하고 끝났습니다.',
      '계획 제출 도구 연결을 고쳤으므로, 다시 시작하면 계획부터 다시 세웁니다.',
    );
  } else if (message.includes('plan validation failed')) {
    lines.push(
      '플래너가 계획을 제출했지만 필수 항목이 빠져서 멈췄습니다.',
      '다시 시작하면 플래너가 빠진 항목을 채워서 다시 제출합니다.',
      message,
    );
  } else if (message.includes('session failed')) {
    lines.push('세션이 실패해서 멈췄습니다.', message);
  } else if (message) {
    lines.push('작업이 멈췄습니다.', message);
  } else {
    lines.push('작업이 멈춰서 사람 확인이 필요합니다.');
    const events = db
      .prepare(
        `SELECT kind, message FROM events WHERE goal_id = ? ORDER BY id DESC LIMIT 3`,
      )
      .all(goalId) as Array<{ kind: string; message: string }>;
    if (events.length > 0) {
      lines.push('', '최근 기록:');
      for (const event of events.reverse()) lines.push(`- ${event.message}`);
    }
    const run = db
      .prepare(
        `SELECT id, role, result_subtype FROM runs WHERE goal_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(goalId) as { id: number; role: string; result_subtype: string | null } | undefined;
    if (run) lines.push(`마지막 run: ${run.id} (${run.role}${run.result_subtype ? ', ' + run.result_subtype : ''})`);
    const tasks = db
      .prepare(`SELECT key, title, status FROM tasks WHERE goal_id = ? ORDER BY id`)
      .all(goalId) as Array<{ key: string; title: string; status: string }>;
    if (tasks.length > 0) {
      lines.push('', '작업 상태:');
      for (const task of tasks) lines.push(`- ${task.key} ${task.title}: ${task.status}`);
    }
  }
  lines.push(
    '',
    '결정할 것: 다시 시작할지, 취소할지입니다. 추가 지시가 있으면 입력란에 적어주세요.',
  );
  return lines.join('\n');
}

export function setGoalStatus(
  db: DatabaseSync,
  goal: GoalRow,
  event: Parameters<typeof transition>[1],
  opts: { fixRounds?: number; maxFixRounds?: number; resumeTo?: GoalStatus; reason?: string } = {},
): TransitionResult {
  const result = transition(goal.status, event, opts);
  if (!result.ok) return result;
  const claimed = db
    .prepare(`UPDATE goals SET status = ?, version = version + 1 WHERE id = ? AND status = ? AND version = ?`)
    .run(result.to, goal.id, goal.status, goal.version ?? 0);
  if (Number(claimed.changes) !== 1) {
    const current = db
      .prepare(`SELECT status FROM goals WHERE id = ?`)
      .get(goal.id) as { status: GoalStatus } | undefined;
    return { ok: false, to: current?.status ?? goal.status, reason: 'state_conflict' };
  }
  if ((event === 'answer' || event === 'retry') && (result.to === 'running' || result.to === 'fixing')) {
    db.prepare(
      `UPDATE tasks SET status = 'todo', attempts = 0, version = version + 1 WHERE goal_id = ? AND status = 'failed'`,
    ).run(goal.id);
  }
  insertEvent(db, {
    actorType: 'daemon',
    factoryId: goal.factory_id,
    goalId: goal.id,
    kind: 'state',
    message: `${goal.status} -> ${result.to} (${event})`,
  });
  if (result.to === 'waiting_human' && goal.status !== 'waiting_human') {
    db.prepare(
      `UPDATE human_requests SET status = 'cancelled', answered_at = datetime('now')
        WHERE goal_id = ? AND kind = 'merge_ready' AND status = 'open'`,
    ).run(goal.id);
    const open = db
      .prepare(
        `SELECT id FROM human_requests
          WHERE goal_id = ? AND status = 'open' AND kind IN ('question', 'plan_approval') LIMIT 1`,
      )
      .get(goal.id);
    if (!open) {
      db.prepare(
        `INSERT INTO human_requests (goal_id, kind, prompt) VALUES (?, 'question', ?)`,
      ).run(
        goal.id,
        opts.reason ?? waitingHumanPrompt(db, goal.id),
      );
    }
  }
  if (goal.status === 'waiting_human' && result.to !== 'waiting_human') {
    db.prepare(
      `UPDATE human_requests SET status = 'cancelled', answered_at = datetime('now')
        WHERE goal_id = ? AND kind = 'question' AND status = 'open'`,
    ).run(goal.id);
  }
  if (event === 'owner_fix' || event === 'pr_fix') {
    db.prepare(
      `UPDATE human_requests SET status = 'cancelled', answered_at = datetime('now')
        WHERE goal_id = ? AND kind = 'merge_ready' AND status = 'open'`,
    ).run(goal.id);
  }
  if (result.to === 'done' || result.to === 'cancelled') {
    db.prepare(
      `UPDATE human_requests SET status = 'cancelled', answered_at = datetime('now')
        WHERE goal_id = ? AND status = 'open'`,
    ).run(goal.id);
  }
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
          `SELECT COUNT(*) AS c FROM goals WHERE factory_id = ? AND status IN (${ACTIVE_GOAL_STATUS_SQL})`,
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
        `SELECT factory_id FROM goals WHERE repo_id = ? AND status IN (${ACTIVE_GOAL_STATUS_SQL}) AND factory_id IS NOT NULL ORDER BY id LIMIT 1`,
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
      const last = db
        .prepare(`SELECT message FROM events WHERE goal_id = ? AND kind = 'dispatch' ORDER BY id DESC LIMIT 1`)
        .get(goal.id) as { message: string } | undefined;
      if (last?.message !== 'no factory available') {
        insertEvent(db, {
          actorType: 'daemon',
          goalId: goal.id,
          kind: 'dispatch',
          message: 'no factory available',
          data: { repo_id: goal.repo_id },
        });
      }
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

export function deriveRetryTarget(
  db: DatabaseSync,
  goal: GoalRow,
  payload: Record<string, unknown>,
): GoalStatus {
  const requested = typeof payload['resume_to'] === 'string' ? payload['resume_to'] : null;
  const resumable: GoalStatus[] = [
    'queued',
    'planning',
    'plan_review',
    'running',
    'reviewing',
    'fixing',
    'ready_to_merge',
  ];
  if (requested && (resumable as string[]).includes(requested)) return requested as GoalStatus;
  const pendingFix = db
    .prepare(
      `SELECT COUNT(*) AS c FROM tasks
        WHERE goal_id = ? AND kind = 'fix' AND status IN ('todo', 'running', 'failed')`,
    )
    .get(goal.id) as { c: number };
  if (pendingFix.c > 0) return 'fixing';
  const implement = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done
         FROM tasks WHERE goal_id = ? AND kind = 'implement'`,
    )
    .get(goal.id) as { total: number; done: number | null };
  if (implement.total > 0 && implement.done === implement.total) {
    const pr = db
      .prepare(`SELECT id FROM artifacts WHERE goal_id = ? AND kind = 'pr' ORDER BY id LIMIT 1`)
      .get(goal.id);
    return pr ? 'reviewing' : 'running';
  }
  const hasTasks = db
    .prepare(`SELECT COUNT(*) AS c FROM tasks WHERE goal_id = ?`)
    .get(goal.id) as { c: number };
  if (hasTasks.c > 0) return 'running';
  const plan = db
    .prepare(`SELECT status FROM plans WHERE goal_id = ? ORDER BY version DESC LIMIT 1`)
    .get(goal.id) as { status: string } | undefined;
  if (plan?.status === 'approved') return 'running';
  if (plan) return 'planning';
  return goal.factory_id ? 'planning' : 'queued';
}

export function hasPendingStop(db: DatabaseSync, goalId: number): boolean {
  const row = db
    .prepare(
      `SELECT c.id FROM controls c JOIN goals g ON g.id = ?
        WHERE c.applied_at IS NULL
          AND ((c.goal_id = g.id AND c.action IN ('pause', 'cancel'))
            OR (c.goal_id IS NULL AND c.factory_id = g.factory_id AND c.action = 'stop'))
        LIMIT 1`,
    )
    .get(goalId);
  return row !== undefined;
}

export function pausedFromStatus(db: DatabaseSync, goal: GoalRow): GoalStatus {
  const row = db
    .prepare(
      `SELECT message FROM events WHERE goal_id = ? AND kind = 'state' AND message LIKE '% -> paused (%'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(goal.id) as { message: string } | undefined;
  const from = row?.message.split(' -> ')[0];
  const resumable: GoalStatus[] = ['queued', 'planning', 'plan_review', 'running', 'reviewing', 'fixing', 'ready_to_merge'];
  return resumable.find((status) => status === from) ?? deriveRetryTarget(db, goal, {});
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
    let payloadError = false;
    if (control.payload) {
      const parsed = parseJson<Record<string, unknown>>(control.payload);
      if (parsed.ok) payload = parsed.value;
      else payloadError = true;
    }
    let result = 'applied';
    const current = getGoal(db, goalId);
    if (!current) break;
    if (payloadError) {
      result = 'ignored: invalid payload JSON';
    } else if (control.action === 'pause') {
      const r = setGoalStatus(db, current, 'pause');
      if (r.ok) paused = true;
      else result = 'ignored: cannot pause';
    } else if (control.action === 'cancel') {
      const r = setGoalStatus(db, current, 'cancel');
      if (r.ok) cancelled = true;
      else result = 'ignored: cannot cancel';
    } else if (control.action === 'retry') {
      const resumeTo = deriveRetryTarget(db, current, payload);
      const check = transition(current.status, 'retry', { resumeTo });
      if (!check.ok) {
        result = 'ignored: cannot retry';
      } else {
        withTransaction(db, () => {
          db.prepare(
            `UPDATE tasks SET status = 'todo', attempts = 0, version = version + 1 WHERE goal_id = ? AND status = 'failed'`,
          ).run(goalId);
          db.prepare(`UPDATE goals SET fix_rounds = 0 WHERE id = ?`).run(goalId);
          db.prepare(`UPDATE pr_checks SET fix_rounds = 0 WHERE goal_id = ?`).run(goalId);
          setGoalStatus(db, current, 'retry', { resumeTo });
        });
        result = 'retried';
      }
    } else if (control.action === 'resume') {
      const requested = typeof payload['resume_to'] === 'string' ? payload['resume_to'] : undefined;
      const resumeTo = requested === 'auto' ? pausedFromStatus(db, current) : (requested as GoalStatus | undefined);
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

export function applyPendingFactoryControls(db: DatabaseSync): { applied: number } {
  const controls = db
    .prepare(
      `SELECT id, factory_id, action, requested_by FROM controls
        WHERE factory_id IS NOT NULL AND goal_id IS NULL AND applied_at IS NULL ORDER BY id ASC`,
    )
    .all() as Array<{ id: number; factory_id: string; action: string; requested_by: number }>;
  let applied = 0;
  for (const control of controls) {
    let result = 'applied';
    const factory = db
      .prepare(`SELECT id, status FROM factories WHERE id = ?`)
      .get(control.factory_id) as { id: string; status: string } | undefined;
    if (!factory) {
      result = 'ignored: factory not found';
    } else if (control.action === 'pause') {
      db.prepare(`UPDATE factories SET status = 'paused' WHERE id = ?`).run(control.factory_id);
    } else if (control.action === 'resume') {
      db.prepare(`UPDATE factories SET status = 'idle' WHERE id = ?`).run(control.factory_id);
    } else if (control.action === 'stop') {
      withTransaction(db, () => {
        db.prepare(`UPDATE factories SET status = 'paused' WHERE id = ?`).run(control.factory_id);
        const active = db
          .prepare(
            `SELECT id FROM goals WHERE factory_id = ? AND status IN (${ACTIVE_GOAL_STATUS_SQL})`,
          )
          .all(control.factory_id) as Array<{ id: number }>;
        for (const row of active) {
          const full = getGoal(db, row.id);
          if (full) setGoalStatus(db, full, 'cancel');
        }
      });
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
      factoryId: control.factory_id,
      kind: 'human_action',
      message: `factory control ${control.action}: ${result}`,
    });
    if (result === 'applied') applied += 1;
  }
  return { applied };
}

export interface ToolCall {
  name: string;
  input: unknown;
}

export function extractToolCalls(message: unknown): ToolCall[] {
  if (typeof message !== 'object' || message === null) return [];
  const record = message as Record<string, unknown>;
  const normalize = (name: string): string =>
    name.startsWith('mcp__factory__') ? name.slice('mcp__factory__'.length) : name;
  const inner = record['message'];
  if (inner && typeof inner === 'object') {
    const content = (inner as Record<string, unknown>)['content'];
    if (Array.isArray(content)) {
      const out: ToolCall[] = [];
      for (const block of content) {
        if (typeof block !== 'object' || block === null) continue;
        const b = block as Record<string, unknown>;
        if (b['type'] === 'tool_use' && typeof b['name'] === 'string') {
          out.push({ name: normalize(b['name']), input: b['input'] });
        }
      }
      if (out.length > 0) return out;
    }
  }
  if (record['type'] === 'tool_use' && typeof record['tool_name'] === 'string') {
    return [{ name: normalize(record['tool_name']), input: record['input'] }];
  }
  if (record['type'] === 'assistant' && typeof record['tool_name'] === 'string') {
    return [{ name: normalize(record['tool_name']), input: record['input'] }];
  }
  if (Array.isArray(record['tool_calls'])) {
    const out: ToolCall[] = [];
    for (const call of record['tool_calls']) {
      if (typeof call === 'object' && call !== null) {
        const c = call as Record<string, unknown>;
        if (typeof c['name'] === 'string') out.push({ name: normalize(c['name']), input: c['input'] });
      }
    }
    return out;
  }
  return [];
}

export function spentTodayUsd(db: DatabaseSync, factoryId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS s FROM runs WHERE factory_id = ? AND date(started_at, 'localtime') = date('now', 'localtime')`,
    )
    .get(factoryId) as { s: number };
  return row.s;
}

export function approvePlan(
  db: DatabaseSync,
  planId: number,
  operatorId: number,
  answer = 'approved',
): { ok: boolean; reason?: string } {
  const plan = db
    .prepare(`SELECT id, goal_id, body, status FROM plans WHERE id = ?`)
    .get(planId) as { id: number; goal_id: number; body: string; status: string } | undefined;
  if (!plan) return { ok: false, reason: 'plan not found' };
  if (plan.status !== 'proposed') return { ok: false, reason: 'plan not proposed' };
  const goal = getGoal(db, plan.goal_id);
  if (!goal) return { ok: false, reason: 'goal not found' };
  if (goal.status !== 'plan_review') return { ok: false, reason: 'goal not in plan_review' };
  const parsed = parseJson<PlanSubmissionDraft>(plan.body);
  if (!parsed.ok) return { ok: false, reason: `plan body is not valid JSON: ${parsed.error}` };
  const draft = parsed.value;
  const validationErrors = validatePlanSubmission(draft, `${goal.title}\n${goal.body}`);
  if (validationErrors.length) {
    return {
      ok: false,
      reason: `계획이 목표 의도와 맞지 않아 승인할 수 없습니다: ${validationErrors.join('; ')}. 계획을 거절하고 보고서 목표로 다시 계획하세요.`,
    };
  }
  const result = withTransaction(db, () => {
    db.prepare(
      `UPDATE plans SET status = 'approved', decided_by = ?, decided_at = datetime('now') WHERE id = ?`,
    ).run(operatorId, planId);
    db.prepare(
      `UPDATE human_requests SET status = 'answered', answer = ?, answered_by = ?, answered_at = datetime('now') WHERE plan_id = ? AND status = 'open'`,
    ).run(answer, operatorId, planId);
    db.prepare(
      `UPDATE tasks SET status = 'cancelled', version = version + 1
        WHERE goal_id = ? AND (plan_id IS NULL OR plan_id != ?)
          AND status IN ('todo', 'blocked', 'failed')`,
    ).run(plan.goal_id, plan.id);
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
    return setGoalStatus(db, goal, 'approve');
  });
  insertEvent(db, {
    actorType: answer === 'approved' ? 'human' : 'daemon',
    operatorId: answer === 'approved' ? operatorId : null,
    goalId: plan.goal_id,
    kind: 'plan_approve',
    message: `plan ${planId} approved${answer === 'approved' ? '' : ` (${answer})`}`,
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
  const result = withTransaction(db, () => {
    db.prepare(
      `UPDATE plans SET status = 'rejected', decided_by = ?, decided_note = ?, decided_at = datetime('now') WHERE id = ?`,
    ).run(operatorId, note, planId);
    db.prepare(
      `UPDATE human_requests SET status = 'answered', answer = ?, answered_by = ?, answered_at = datetime('now') WHERE plan_id = ? AND status = 'open'`,
    ).run(note ? `rejected: ${note}` : 'rejected', operatorId, planId);
    return setGoalStatus(db, goal, 'reject');
  });
  insertEvent(db, {
    actorType: 'human',
    operatorId,
    goalId: plan.goal_id,
    kind: 'plan_reject',
    message: `plan ${planId} rejected`,
  });
  return { ok: result.ok, reason: result.reason };
}

export function goalHistorySummary(db: DatabaseSync, goalId: number): string {
  const parts: string[] = [];
  try {
    const decisions = db.prepare(`SELECT topic, choice FROM decisions WHERE goal_id = ? AND status IN ('active','accepted') ORDER BY id DESC LIMIT 10`).all(goalId) as Array<{topic:string;choice:string}>;
    if (decisions.length) parts.push('Recorded decisions:\n' + decisions.map(d => `- ${d.topic}: ${d.choice}`).join('\n'));
    const messages = db.prepare(`SELECT author, substr(body, 1, 200) AS body FROM goal_messages WHERE goal_id = ? ORDER BY id DESC LIMIT 10`).all(goalId) as Array<{author:string;body:string}>;
    if (messages.length) parts.push('Recent agent discussion:\n' + messages.reverse().map(m => `- ${m.author}: ${m.body}`).join('\n'));
    const comments = db.prepare(`SELECT author, substr(body, 1, 200) AS body FROM goal_comments WHERE goal_id = ? ORDER BY id DESC LIMIT 10`).all(goalId) as Array<{author:string;body:string}>;
    if (comments.length) parts.push('Owner feedback and master replies:\n' + comments.reverse().map(c => `- ${c.author}: ${c.body}`).join('\n'));
  } catch {
    return '';
  }
  return parts.length ? 'History from the factory database. Judge from this record and discuss with the other agents through it:\n\n' + parts.join('\n\n') : '';
}
