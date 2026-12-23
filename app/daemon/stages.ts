import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, getSchemaVersion, withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL, applyPendingMigrations } from '../shared/db.ts';
import { transition, dependenciesDone, MAX_FIX_ROUNDS } from './machine.ts';
import { getSetting, getSettingBoolean, getSettingNumber } from '../shared/settings.ts';
import type { GoalStatus, TaskStatus, SessionRole, RunTrigger } from '../shared/types.ts';
import { dispatch } from './dispatcher.ts';
import type { SdkQueryFactory, ResultLike, LoopDeps } from './sessions.ts';
import {
  validatePlanSubmission,
  normalizePlanSubmission,
  normalizePlanTasks,
  validateBranchForPush,
  validateReviewSubmission,
  normalizeReviewSubmission,
  goalRequiresReportDeliverable,
  goalForbidsPr,
  isLowRiskPlan,
  filesOutsideScope,
} from './tools.ts';
import type { PlanSubmissionDraft } from './tools.ts';
import { branchName, worktreePath, availableWorktreePath, buildFetchCommand, buildWorktreeAddCommand, buildPushCommand, buildPrCreateCommand, buildWorktreeRemoveCommand, ensureModuleBoundary } from './git.ts';
import {
  recordAssumption,
  resolveBlock,
  judgeAssumptions,
  unreviewedAssumptions,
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
  recordGoalMessage,
  getGoal,
  setGoalStatus,
  spentTodayUsd,
  approvePlan,
  rejectPlan,
  buildSessionPrompt,
  goalHistorySummary,
  restartInstructionPrompt,
  defaultExecuteGit,
  defaultGitOutput,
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
import { capturePreview, PREVIEW_TIMEOUT_MS } from './preview.ts';
import { runSession, isDeferredOutcome, stopRequested, STOP_POLL_MS } from './runsession.ts';
import type { RunSessionInput, RunSessionOutcome } from './runsession.ts';


export const LATEST_PLAN_TASKS_SQL = `AND (plan_id = (SELECT MAX(id) FROM plans WHERE plans.goal_id = tasks.goal_id) OR NOT EXISTS (SELECT 1 FROM plans WHERE plans.goal_id = tasks.goal_id))`;

export function nextFixKey(db: DatabaseSync, goalId: number, prefix: string): string {
  const rows = db
    .prepare(`SELECT key FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'fix'`)
    .all(goalId) as Array<{ key: string }>;
  const taken = new Set(rows.map((row) => row.key));
  let n = rows.length + 1;
  while (taken.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

function repoCwd(db: DatabaseSync, repoId: number, deps: LoopDeps): string {
  const repo = db
    .prepare(`SELECT local_path FROM repos WHERE id = ?`)
    .get(repoId) as { local_path: string | null } | undefined;
  return repo?.local_path ?? deps.repoRoot;
}

function planDeliverable(db: DatabaseSync, goalId: number): 'code' | 'report' {
  const plan = db
    .prepare(`SELECT body FROM plans WHERE goal_id = ? ORDER BY version DESC LIMIT 1`)
    .get(goalId) as { body: string } | undefined;
  const goal = db.prepare(`SELECT title, body FROM goals WHERE id = ?`).get(goalId) as
    | { title: string; body: string }
    | undefined;
  if (goal && goalRequiresReportDeliverable(`${goal.title}\n${goal.body}`)) return 'report';
  if (!plan) return 'code';
  const parsed = parseJson<{ deliverable?: string }>(plan.body);
  return parsed.ok && parsed.value.deliverable === 'report' ? 'report' : 'code';
}

function endsAsReport(db: DatabaseSync, goalId: number): boolean {
  if (planDeliverable(db, goalId) !== 'report') return false;
  if (getSettingBoolean(db, 'rule_report_no_pr', true)) return true;
  const goal = getGoal(db, goalId);
  return goal !== null && goalForbidsPr(`${goal.title}\n${goal.body}`);
}

function lowRiskPlan(db: DatabaseSync, deps: LoopDeps, goal: GoalRow, body: string): boolean {
  const parsed = parseJson<PlanSubmissionDraft>(body);
  if (!parsed.ok) return false;
  const root = repoCwd(db, goal.repo_id, deps);
  return isLowRiskPlan(parsed.value, (relative) => {
    try {
      return fs.statSync(path.join(root, relative)).isDirectory();
    } catch {
      return false;
    }
  });
}

function isScheduledGoal(db: DatabaseSync, goalId: number): boolean {
  return db.prepare(`SELECT 1 FROM goals WHERE id = ? AND schedule_id IS NOT NULL`).get(goalId) !== undefined;
}

function planGateMode(db: DatabaseSync): 'enforce' | 'observe' | 'off' {
  const mode = getSetting(db, 'rule_gate_mode');
  return mode === 'observe' || mode === 'off' ? mode : 'enforce';
}

export const SCOPE_ALLOW_ANSWER = '범위 허용';

function scopeAllowedByOwner(db: DatabaseSync, goalId: number): boolean {
  const row = db
    .prepare(
      `SELECT answer FROM human_requests
        WHERE goal_id = ? AND kind = 'question' AND status = 'answered' AND answered_by IS NOT NULL
        ORDER BY id DESC LIMIT 1`,
    )
    .get(goalId) as { answer: string | null } | undefined;
  return row?.answer?.includes(SCOPE_ALLOW_ANSWER) ?? false;
}

function changedOutsideScope(
  gitOutput: (argv: string[]) => string,
  worktree: string,
  defaultBranch: string,
  ownedPaths: readonly string[],
  mergedBranches: readonly string[],
): string[] {
  const changed = (ref: string): string[] =>
    gitOutput(['git', '-C', worktree, 'diff', '--name-only', '--no-renames', '-z', `origin/${defaultBranch}...${ref}`])
      .split('\0')
      .filter(Boolean);
  const inherited = new Set(mergedBranches.flatMap(changed));
  return filesOutsideScope(changed('HEAD'), ownedPaths).filter((file) => !inherited.has(file));
}

function startBaseMerge(
  executeGit: (argv: string[]) => void,
  repoRoot: string,
  worktree: string,
  defaultBranch: string,
): boolean {
  const merging = (): boolean => {
    try {
      executeGit(['git', '-C', worktree, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
      return true;
    } catch {
      return false;
    }
  };
  if (merging()) return true;
  try {
    executeGit(buildFetchCommand(repoRoot));
    executeGit(['git', '-C', worktree, 'merge', '--no-ff', '--no-edit', `origin/${defaultBranch}`]);
    return true;
  } catch {
    return merging();
  }
}

function hasConflictMarkers(gitOutput: (argv: string[]) => string, worktree: string): boolean {
  return gitOutput(['git', '-C', worktree, 'diff', '--name-only', '--diff-filter=U', '-z'])
    .split('\0')
    .filter(Boolean)
    .some((file) => {
      const absolute = path.join(worktree, file);
      return fs.existsSync(absolute) && /^(<<<<<<<|>>>>>>>) /m.test(fs.readFileSync(absolute, 'utf-8'));
    });
}

function collectReport(db: DatabaseSync, deps: LoopDeps, goal: GoalRow, runId: number): void {
  const existing = db
    .prepare(`SELECT id FROM goal_messages WHERE goal_id = ? AND kind = 'report' LIMIT 1`)
    .get(goal.id) as { id: number } | undefined;
  if (existing) return;
  const tasks = db
    .prepare(
      `SELECT contract, worktree_path FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND worktree_path IS NOT NULL ORDER BY id`,
    )
    .all(goal.id) as Array<{ contract: string; worktree_path: string }>;
  const seen = new Set<string>();
  const sections: string[] = [];
  let total = 0;
  for (const task of tasks) {
    const contract = parseJson<{ owned_paths?: string[] }>(task.contract);
    if (!contract.ok) continue;
    const worktree = path.resolve(deps.workRoot, task.worktree_path);
    for (const owned of contract.value.owned_paths ?? []) {
      if (!/\.(md|txt)$/i.test(owned)) continue;
      const file = path.resolve(worktree, owned);
      if (!file.startsWith(worktree + path.sep) || seen.has(owned)) continue;
      seen.add(owned);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const body = fs.readFileSync(file, 'utf-8').slice(0, 100000);
      if (total + body.length > 300000) continue;
      total += body.length;
      sections.push(`## ${owned}\n\n${body}`);
      db.prepare(
        `INSERT INTO artifacts (goal_id, run_id, kind, ref, note) VALUES (?, ?, 'file', ?, ?)`,
      ).run(goal.id, runId, owned, `보고서: ${goal.title}`);
    }
  }
  recordGoalMessage(db, {
    goalId: goal.id,
    author: 'system',
    kind: 'report',
    body: sections.length
      ? sections.join('\n\n---\n\n')
      : '보고서 파일을 찾지 못했습니다. 목표 상세의 diff와 작업 기록을 확인하세요.',
    runId,
  });
}

function mergeBranchesIntoWorktree(
  db: DatabaseSync,
  deps: LoopDeps,
  goal: GoalRow,
  worktreeAbs: string,
  branches: string[],
): { ok: boolean; error?: string } {
  if (!fs.existsSync(path.join(worktreeAbs, '.git'))) return { ok: true };
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  const gitOutput = deps.gitOutput ?? (deps.executeGit ? null : defaultGitOutput);
  for (const branch of [...new Set(branches)]) {
    if (gitOutput) {
      try {
        gitOutput(['git', '-C', worktreeAbs, 'merge-base', '--is-ancestor', branch, 'HEAD']);
        continue;
      } catch {
      }
    }
    try {
      executeGit(['git', '-C', worktreeAbs, 'merge', '--no-ff', '--no-edit', branch]);
      if (gitOutput) {
        gitOutput(['git', '-C', worktreeAbs, 'merge-base', '--is-ancestor', branch, 'HEAD']);
      }
      recordGoalMessage(db, {
        goalId: goal.id,
        author: 'system',
        kind: 'branch_merge',
        body: `작업 브랜치 ${branch}를 현재 작업 공간에 합쳤습니다.`,
      });
    } catch (err) {
      try {
        executeGit(['git', '-C', worktreeAbs, 'merge', '--abort']);
      } catch {
      }
      return { ok: false, error: `${branch}: ${err instanceof Error ? err.message : 'merge failed'}` };
    }
  }
  return { ok: true };
}

export async function runGoalStep(
  db: DatabaseSync,
  deps: LoopDeps,
  goalId: number,
): Promise<{ goalId: number; status: GoalStatus; prBranch: string | null }> {
  let prBranch: string | null = null;
  for (let step = 0; step < MAX_GOAL_STEPS; step += 1) {
    const goal = getGoal(db, goalId);
    if (!goal) throw new Error(`goal not found: ${goalId}`);
    const status = goal.status;
    if (hasPendingStop(db, goalId)) return { goalId, status, prBranch };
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
      let prompt = buildSessionPrompt('Plan', goal, knowledge, restartInstructionPrompt(db, goalId), goalHistorySummary(db, goalId), getSetting(db, 'global_rules') ?? '', getSetting(db, 'model_strengths') ?? '', getSettingBoolean(db, 'rule_agent_add_steps', true));
      const firstPrompt = prompt;
      let outcome: Awaited<ReturnType<typeof runSession>> | null = null;
      let draft: ReturnType<typeof normalizePlanSubmission> | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        outcome = await runSession(db, deps, {
          goalId,
          taskId: null,
          role: 'planner',
          factoryId: goal.factory_id ?? '',
          trigger: attempt === 0 ? 'start' : 'resume_answer',
          prompt,
          cwd: repoCwd(db, goal.repo_id, deps),
          sessionId: (getGoal(db, goalId)?.master_session_id ?? goal.master_session_id) ?? undefined,
        });
        if (outcome.sessionId) {
          db.prepare(`UPDATE goals SET master_session_id = ? WHERE id = ?`).run(outcome.sessionId, goalId);
        }
        if (isDeferredOutcome(outcome)) {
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
        if (outcome.error) {
          insertEvent(db, {
            actorType: 'daemon',
            runId: outcome.runId,
            factoryId: goal.factory_id,
            goalId,
            kind: 'error',
            message: `planner session failed: ${outcome.error}`,
          });
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'escalate', { reason: '계획 세션이 실패했습니다. 다시 시작하면 계획부터 다시 세웁니다.' });
          return { goalId, status: 'waiting_human', prBranch };
        }
        const call = outcome.toolCalls.find((c) => c.name === 'submit_plan');
        if (!call) {
          insertEvent(db, {
            actorType: 'daemon',
            runId: outcome.runId,
            factoryId: goal.factory_id,
            goalId,
            kind: 'error',
            message: 'planner finished without submit_plan',
          });
          prompt = (outcome.sessionId ? '' : `${firstPrompt}\n\n`) +
            'You finished without calling submit_plan. Call submit_plan now with the full plan. Every contract field is required: spec, acceptance, scope_in, scope_out, owned_paths, defaults, verify_cmd, topics.';
          continue;
        }
        draft = normalizePlanSubmission(call.input as PlanSubmissionDraft);
        const errors = validatePlanSubmission(draft, `${goal.title}\n${goal.body}`);
        if (errors.length === 0) break;
        insertEvent(db, {
          actorType: 'daemon',
          runId: outcome.runId,
          factoryId: goal.factory_id,
          goalId,
          kind: 'error',
          message: `plan validation failed: ${errors.join('; ')}`,
        });
        draft = null;
        prompt = (outcome.sessionId ? '' : `${firstPrompt}\n\nThe plan submitted last time: ${JSON.stringify(call.input)}\n\n`) +
          'Your submitted plan failed validation:\n' +
          errors.map((e) => '- ' + e).join('\n') +
          '\nFix every item and call submit_plan again with the complete corrected plan.';
      }
      if (!draft || !outcome) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '마스터가 3번 시도해도 유효한 계획을 제출하지 못했습니다. 추가 지시를 적고 다시 시작하거나 취소하세요.' });
        return { goalId, status: 'waiting_human', prBranch };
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
      ).run(
        goalId,
        [
          draft.deliverable === 'report'
            ? '보고서 목표입니다. 승인하면 조사와 보고서 작성만 하고, push와 PR 없이 대시보드 보고서로 끝납니다.'
            : '코드 변경 목표입니다. 승인하면 실행 후 PR까지 만듭니다.',
          '',
          draft.summary ?? '',
          '',
          ...(draft.tasks ?? []).map((task) => `- ${task.key} ${task.title}`),
        ].join('\n'),
        planId,
        outcome.runId,
      );
      recordGoalMessage(db, {
        goalId,
        author: 'master',
        kind: 'plan',
        body: `계획을 제출했습니다. ${draft.summary ?? ''}\n` + (draft.tasks ?? []).map((task) => `- ${task.key} ${task.title}`).join('\n'),
        runId: outcome.runId,
      });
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
      if (!deps.approvePlan) {
        const gateMode = planGateMode(db);
        const lowRisk = getSettingBoolean(db, 'rule_auto_approve_low_risk', true) && lowRiskPlan(db, deps, goal, plan.body);
        const current = getGoal(db, goalId);
        if (current && !isScheduledGoal(db, goalId) && (lowRisk || gateMode !== 'enforce')) {
          const approved = approvePlan(db, plan.id, current.created_by, lowRisk ? '저위험 자동 승인' : '게이트 모드 자동 승인');
          if (approved.ok) {
            if (!lowRisk && gateMode === 'observe') {
              insertEvent(db, {
                actorType: 'daemon',
                factoryId: goal.factory_id,
                goalId,
                kind: 'gate',
                message: `gate observe: plan ${plan.id} would have waited for owner approval`,
              });
            }
            continue;
          }
        }
        return { goalId, status, prBranch };
      }
      const approve = deps.approvePlan(goalId, plan.id);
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
        const integrationTask = db
          .prepare(
            `SELECT branch, worktree_path FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND worktree_path IS NOT NULL ORDER BY id LIMIT 1`,
          )
          .get(goalId) as { branch: string | null; worktree_path: string } | undefined;
        if (integrationTask) {
          const siblings = db
            .prepare(
              `SELECT DISTINCT branch FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND branch IS NOT NULL AND branch != ?`,
            )
            .all(goalId, integrationTask.branch ?? '') as Array<{ branch: string }>;
          const merged = mergeBranchesIntoWorktree(
            db,
            deps,
            goal,
            path.join(deps.workRoot, integrationTask.worktree_path),
            siblings.map((row) => row.branch),
          );
          if (!merged.ok) {
            insertEvent(db, {
              actorType: 'daemon',
              factoryId: goal.factory_id,
              goalId,
              kind: 'error',
              message: `task branch integration failed: ${merged.error ?? 'merge failed'}`,
            });
            const current = getGoal(db, goalId);
            if (current) {
              setGoalStatus(db, current, 'escalate', {
                reason: [
                  '병렬 작업 결과를 하나로 합치지 못했습니다.',
                  '충돌이나 커밋되지 않은 변경 때문일 수 있어, 통합 확인과 리뷰를 돌리지 않고 멈췄습니다.',
                  '결정할 것: 충돌을 직접 해결한 뒤 다시 시작할지, 추가 지시를 적어 마스터가 조율하게 할지, 취소할지입니다.',
                ].join('\n'),
              });
            }
            return { goalId, status: 'waiting_human', prBranch };
          }
        }
        const checked = db
          .prepare(`SELECT COUNT(*) AS c FROM events WHERE goal_id = ? AND kind = 'master_check'`)
          .get(goalId) as { c: number };
        if (checked.c === 0) {
          const implTask = db
            .prepare(
              `SELECT worktree_path FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND worktree_path IS NOT NULL ORDER BY id LIMIT 1`,
            )
            .get(goalId) as { worktree_path: string } | undefined;
          const taskRows = db
            .prepare(`SELECT key, title, status FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} ORDER BY id`)
            .all(goalId) as Array<{ key: string; title: string; status: string }>;
          const outcome = await runSession(db, deps, {
            goalId,
            taskId: null,
            role: 'planner',
            master: true,
            factoryId: goal.factory_id ?? '',
            trigger: 'resume_answer',
            prompt: [
              `You are the master session coordinating goal ${goalId}: ${goal.title}`,
              goal.body,
              '',
              'All implementation tasks are done on the shared goal branch. Tasks:',
              ...taskRows.map((task) => `- ${task.key} ${task.title}: ${task.status}`),
              '',
              'Check the actual branch state in this worktree (git log, git diff against the base branch, file list). Confirm every task result is integrated and the goal is actually met, not just each task in isolation.',
              'If something is missing or inconsistent, call master_decision with action "retry" and a concrete instruction for a fix task. If the goal is met, call master_decision with action "ask_human" and question "통합 확인 완료" (this means proceed to review; the owner is not actually asked).',
              'Do not implement anything yourself.',
            ].join('\n'),
            cwd: implTask ? path.join(deps.workRoot, implTask.worktree_path) : repoCwd(db, goal.repo_id, deps),
            sessionId: goal.master_session_id ?? undefined,
          });
          if (outcome.sessionId) {
            db.prepare(`UPDATE goals SET master_session_id = ? WHERE id = ?`).run(outcome.sessionId, goalId);
          }
          if (isDeferredOutcome(outcome)) {
            return { goalId, status: getGoal(db, goalId)?.status ?? status, prBranch };
          }
          if (outcome.limited) {
            const current = getGoal(db, goalId);
            if (current) setGoalStatus(db, current, 'limit');
            return { goalId, status: 'limited', prBranch };
          }
          const decision = outcome.toolCalls.find((c) => c.name === 'master_decision')?.input as
            | { action?: string; instruction?: string; question?: string }
            | undefined;
          insertEvent(db, {
            actorType: 'daemon',
            runId: outcome.runId,
            factoryId: goal.factory_id,
            goalId,
            kind: 'master_check',
            message: `integration check: ${decision?.action ?? 'no_decision'}`,
          });
          recordGoalMessage(db, {
            goalId,
            author: 'master',
            kind: 'integration_check',
            body: decision?.action === 'retry'
              ? `통합 확인에서 부족한 점을 찾았습니다. 수정 작업을 지시합니다: ${decision.instruction ?? ''}`
              : '통합 확인 완료. 모든 작업 결과가 목표 브랜치에 모였고 목표를 충족합니다. 리뷰로 넘깁니다.',
            runId: outcome.runId,
          });
          if (decision?.action === 'retry' && decision.instruction) {
            const impl = db
              .prepare(`SELECT plan_id, contract FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' ORDER BY id LIMIT 1`)
              .get(goalId) as { plan_id: number | null; contract: string } | undefined;
            const baseContract = impl ? parseJson<Record<string, unknown>>(impl.contract) : { ok: false as const };
            const fixContract = {
              ...(baseContract.ok ? baseContract.value : {}),
              spec: decision.instruction,
              acceptance: 'The master integration instruction is addressed and the verify command passes.',
            };
            db.prepare(
              `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
               VALUES (?, ?, ?, 'fix', '마스터 통합 수정', ?, '[]', 'todo')`,
            ).run(goalId, impl?.plan_id ?? null, nextFixKey(db, goalId, 'FIXM'), JSON.stringify(fixContract));
            const current = getGoal(db, goalId);
            if (current) setGoalStatus(db, current, 'review_changes');
            continue;
          }
        }
        if (endsAsReport(db, goalId)) {
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'all_done_report');
          continue;
        }
        const pr = buildPrPayload(db, deps, goal);
        if (!pr.ok) {
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'escalate', { reason: `PR을 만들지 못했습니다: ${pr.error ?? '알 수 없는 오류'}. 다시 시작하면 PR 단계부터 재시도합니다.` });
          return { goalId, status: 'waiting_human', prBranch };
        }
        prBranch = pr.branch;
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'all_done_pr');
        continue;
      }
      const implTask = db
        .prepare(`SELECT branch FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND branch IS NOT NULL ORDER BY id LIMIT 1`)
        .get(goalId) as { branch: string } | undefined;
      const hasPr = db.prepare(`SELECT id FROM artifacts WHERE goal_id = ? AND kind = 'pr' LIMIT 1`).get(goalId) !== undefined;
      if (implTask?.branch && !hasPr && !endsAsReport(db, goalId)) {
        const pr = buildPrPayload(db, deps, goal);
        if (!pr.ok) {
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'escalate', { reason: `PR을 만들지 못했습니다: ${pr.error ?? '알 수 없는 오류'}. 다시 시작하면 PR 단계부터 재시도합니다.` });
          return { goalId, status: 'waiting_human', prBranch };
        }
        prBranch = pr.branch;
      } else if (implTask?.branch && !endsAsReport(db, goalId)) {
        const repoRow = db
          .prepare(`SELECT local_path FROM repos WHERE id = ?`)
          .get(goal.repo_id) as { local_path: string | null } | undefined;
        try {
          (deps.executeGit ?? defaultExecuteGit)(
            buildPushCommand(implTask.branch, 'daemon', repoRow?.local_path ?? deps.repoRoot),
          );
        } catch (err) {
          insertEvent(db, {
            actorType: 'daemon',
            factoryId: goal.factory_id,
            goalId,
            kind: 'error',
            message: `fix push failed for ${implTask.branch}: ${err instanceof Error ? err.message : 'push failed'}`,
          });
          db.prepare(
            `UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = (
               SELECT id FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'fix' AND status = 'done' ORDER BY id DESC LIMIT 1
             )`,
          ).run(goalId);
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'escalate', { reason: '리뷰 수정 내용을 PR 브랜치에 올리지 못했습니다. 개입함에서 다시 시작하면 수정 단계부터 재시도합니다.' });
          return { goalId, status: 'waiting_human', prBranch };
        }
        prBranch = implTask.branch;
      }
      const current = getGoal(db, goalId);
      if (current) setGoalStatus(db, current, 'fix_done');
      continue;
    }
    if (status === 'reviewing') {
      const knowledge = knowledgePrompt(db, goal.repo_id);
      const implTask = db
        .prepare(
          `SELECT branch, worktree_path FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND worktree_path IS NOT NULL ORDER BY id LIMIT 1`,
        )
        .get(goalId) as { branch: string | null; worktree_path: string } | undefined;
      const planRow = db
        .prepare(`SELECT summary, body FROM plans WHERE goal_id = ? ORDER BY version DESC LIMIT 1`)
        .get(goalId) as { summary: string; body: string } | undefined;
      const repoRow = db
        .prepare(`SELECT default_branch FROM repos WHERE id = ?`)
        .get(goal.repo_id) as { default_branch: string } | undefined;
      const reviewCwd = implTask
        ? path.join(deps.workRoot, implTask.worktree_path)
        : repoCwd(db, goal.repo_id, deps);
      if (implTask) ensureModuleBoundary(deps.workRoot);
      if (implTask?.branch) {
        const siblings = db
          .prepare(
            `SELECT DISTINCT branch FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND branch IS NOT NULL AND branch != ?`,
          )
          .all(goalId, implTask.branch) as Array<{ branch: string }>;
        const executeGit = deps.executeGit ?? defaultExecuteGit;
        for (const sibling of siblings) {
          try {
            executeGit(['git', '-C', reviewCwd, 'merge', '--no-ff', '--no-edit', sibling.branch]);
            executeGit(['git', '-C', reviewCwd, 'merge-base', '--is-ancestor', sibling.branch, 'HEAD']);
            recordGoalMessage(db, {
              goalId,
              author: 'system',
              kind: 'branch_merge',
              body: `작업 브랜치 ${sibling.branch}를 목표 브랜치 ${implTask.branch}에 합쳤습니다.`,
            });
          } catch (err) {
            try {
              executeGit(['git', '-C', reviewCwd, 'merge', '--abort']);
            } catch {
            }
            insertEvent(db, {
              actorType: 'daemon',
              factoryId: goal.factory_id,
              goalId,
              kind: 'error',
              message: `sibling branch merge failed for ${sibling.branch}: ${err instanceof Error ? err.message : 'merge failed'}`,
            });
            const current = getGoal(db, goalId);
            if (current) {
              setGoalStatus(db, current, 'escalate', {
                reason: [
                  `작업 브랜치 ${sibling.branch}를 PR 브랜치 ${implTask.branch}에 합치지 못했습니다.`,
                  '충돌이나 커밋되지 않은 변경 때문일 수 있어, 리뷰를 돌리지 않고 멈췄습니다.',
                  '결정할 것: 충돌을 직접 해결한 뒤 다시 시작할지, 추가 지시를 적어 마스터가 조율하게 할지, 취소할지입니다.',
                ].join('\n'),
              });
            }
            return { goalId, status: 'waiting_human', prBranch };
          }
        }
        if (!endsAsReport(db, goalId) && fs.existsSync(path.join(reviewCwd, '.git'))) {
          try {
            const reviewBranch = implTask.branch;
            const gitOutput = deps.gitOutput ?? (deps.executeGit ? null : defaultGitOutput);
            if (gitOutput) {
              const head = gitOutput(['git', '-C', reviewCwd, 'rev-parse', 'HEAD']).trim();
              const remoteSha = () =>
                gitOutput(['git', '-C', reviewCwd, 'ls-remote', 'origin', reviewBranch])
                  .trim()
                  .split(/\s+/)[0];
              if (remoteSha() !== head) {
                executeGit(buildPushCommand(implTask.branch, 'daemon', reviewCwd));
              }
              const remote = remoteSha();
              if (!head || remote !== head) {
                throw new Error(`remote ${implTask.branch} is ${remote || 'missing'}, local HEAD is ${head || 'missing'}`);
              }
            } else if (siblings.length > 0) {
              executeGit(buildPushCommand(implTask.branch, 'daemon', reviewCwd));
            }
          } catch (err) {
            insertEvent(db, {
              actorType: 'daemon',
              factoryId: goal.factory_id,
              goalId,
              kind: 'error',
              message: `merged branch push failed: ${err instanceof Error ? err.message : 'push failed'}`,
            });
            const current = getGoal(db, goalId);
            if (current) {
              setGoalStatus(db, current, 'escalate', {
                reason: [
                  `PR 브랜치 ${implTask.branch}를 원격에 올리거나 원격 상태가 로컬과 같은지 확인하지 못했습니다.`,
                  'PR 파일이 최신 상태인지 보장할 수 없어 리뷰를 돌리지 않고 멈췄습니다.',
                  '결정할 것: 원격 상태를 확인한 뒤 다시 시작할지, 취소할지입니다.',
                ].join('\n'),
              });
            }
            return { goalId, status: 'waiting_human', prBranch };
          }
        }
      }
      const assumptions = unreviewedAssumptions(db, goalId);
      const reviewPrompt = [
        buildSessionPrompt('Review', goal, knowledge, restartInstructionPrompt(db, goalId), goalHistorySummary(db, goalId), getSetting(db, 'global_rules') ?? '', getSetting(db, 'model_strengths') ?? ''),
        '',
        `Branch under review: ${implTask?.branch ?? '(unknown)'}`,
        `Base branch: ${repoRow?.default_branch ?? 'main'}`,
        'You are in the implementation worktree. Review the actual change with `git diff origin/' +
          (repoRow?.default_branch ?? 'main') +
          '...HEAD` and `git log --oneline`, then check it against the approved plan below.',
        'Use verdict "changes" with one finding per required fix when anything must change.',
        ...(assumptions.length > 0
          ? [
              '',
              'The agents made these assumptions instead of asking. Judge each one in the assumptions field by its decision_id. Reject one only when it conflicts with the goal, the plan, or the repository; a rejected assumption is sent back as a required fix, so give the reason.',
              ...assumptions.map((a) => `- decision_id ${a.id}: ${a.topic}: ${a.choice}${a.rationale ? ` (${a.rationale})` : ''}`),
            ]
          : []),
        '',
        'Approved plan:',
        planRow?.body ?? planRow?.summary ?? '(no plan recorded)',
      ].join('\n');
      let prompt = reviewPrompt;
      let outcome: Awaited<ReturnType<typeof runSession>> | null = null;
      let review: ReturnType<typeof normalizeReviewSubmission> | null = null;
      let reviewSessionId: string | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        outcome = await runSession(db, deps, {
          goalId,
          taskId: null,
          role: 'review',
          factoryId: goal.factory_id ?? '',
          trigger: attempt === 0 ? 'start' : 'resume_answer',
          prompt,
          cwd: reviewCwd,
          sessionId: reviewSessionId,
        });
        if (outcome.sessionId) reviewSessionId = outcome.sessionId;
        if (isDeferredOutcome(outcome)) {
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
        if (outcome.error) {
          insertEvent(db, {
            actorType: 'daemon',
            runId: outcome.runId,
            factoryId: goal.factory_id,
            goalId,
            kind: 'error',
            message: `review session failed: ${outcome.error}`,
          });
          const current = getGoal(db, goalId);
          if (current) setGoalStatus(db, current, 'escalate', { reason: '리뷰 세션이 실패했습니다. 다시 시작하면 리뷰부터 재시도합니다.' });
          return { goalId, status: 'waiting_human', prBranch };
        }
        const call = outcome.toolCalls.find((c) => c.name === 'submit_review');
        if (!call) {
          prompt = (outcome.sessionId ? '' : `${reviewPrompt}\n\n`) + 'You finished without calling submit_review. Call submit_review now: verdict "pass" or "changes", findings as objects with a summary each (required when changes), assumptions with verdict accepted or rejected.';
          continue;
        }
        review = normalizeReviewSubmission(call.input);
        const errors = validateReviewSubmission(review);
        if (errors.length === 0) break;
        insertEvent(db, {
          actorType: 'daemon',
          runId: outcome.runId,
          factoryId: goal.factory_id,
          goalId,
          kind: 'error',
          message: `review validation failed: ${errors.join('; ')}`,
        });
        review = null;
        prompt = (outcome.sessionId ? '' : `${reviewPrompt}\n\nThe review submitted last time: ${JSON.stringify(call.input)}\n\n`) +
          'Your submitted review failed validation:\n' +
          errors.map((e) => '- ' + e).join('\n') +
          '\nFix every item and call submit_review again. verdict is "pass" or "changes"; each finding needs a summary; each assumption verdict is "accepted" or "rejected".';
      }
      if (!review || !outcome) {
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '리뷰 세션이 3번 시도해도 유효한 판정을 제출하지 못했습니다. 다시 시작하면 리뷰부터 재시도합니다.' });
        return { goalId, status: 'waiting_human', prBranch };
      }
      const judgments = (review.assumptions ?? []).filter((judgment) =>
        assumptions.some((assumption) => assumption.id === judgment.decision_id),
      );
      judgeAssumptions(db, goalId, outcome.runId, judgments, false);
      const rejectedAssumptions = judgments.filter((judgment) => judgment.verdict === 'rejected');
      if (rejectedAssumptions.length > 0) {
        review = {
          ...review,
          verdict: 'changes',
          findings: [
            ...(review.findings ?? []),
            ...rejectedAssumptions.map((judgment) => {
              const assumption = assumptions.find((item) => item.id === judgment.decision_id);
              return {
                summary: `가정을 바로잡는다: ${assumption?.topic ?? ''} = ${assumption?.choice ?? ''}. 거절 이유: ${judgment.reason?.trim() || '리뷰 기록 참고'}`,
              };
            }),
          ],
        };
      }
      db.prepare(
        `INSERT INTO artifacts (goal_id, run_id, kind, ref, note) VALUES (?, ?, 'review', ?, ?)`,
      ).run(goalId, outcome.runId, `review:${outcome.runId}`, review.verdict ?? '');
      const isReport = endsAsReport(db, goalId);
      recordGoalMessage(db, {
        goalId,
        author: 'agent',
        kind: 'review',
        body: review.verdict === 'pass'
          ? isReport
            ? '리뷰 통과. 보고서를 대시보드에 올리고 목표를 완료합니다. PR은 만들지 않습니다.'
            : '리뷰 통과. GitHub 테스트 결과를 확인한 뒤 merge를 요청합니다.'
          : '리뷰 수정 요청:\n' + (review.findings ?? []).map((f) => `- ${f.summary ?? ''}`).join('\n'),
        runId: outcome.runId,
      });
      if (review.verdict === 'pass' && isReport) {
        collectReport(db, deps, goal, outcome.runId);
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'report_done');
        return { goalId, status: 'done', prBranch: null };
      }
      if (review.verdict === 'pass') {
        const previewStopper = new AbortController();
        const previewTimer = setInterval(() => {
          if (stopRequested(db, goalId, 'reviewing')) previewStopper.abort();
        }, STOP_POLL_MS);
        await capturePreview(db, deps, goal, reviewCwd, AbortSignal.any([previewStopper.signal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)])).finally(() =>
          clearInterval(previewTimer),
        );
        const current = getGoal(db, goalId);
        if (current) setGoalStatus(db, current, 'review_pass');
        const prArtifact = db
          .prepare(`SELECT ref FROM artifacts WHERE goal_id = ? AND kind = 'pr' ORDER BY id DESC LIMIT 1`)
          .get(goalId) as { ref: string } | undefined;
        if (deps.viewPr && prArtifact) return { goalId, status: 'ready_to_merge', prBranch };
        db.prepare(
          `INSERT INTO human_requests (goal_id, kind, prompt, created_run_id) VALUES (?, 'merge_ready', ?, ?)`,
        ).run(
          goalId,
          [
            '리뷰를 통과했습니다. GitHub에서 PR을 merge하세요.',
            prArtifact ? `PR: ${prArtifact.ref}` : `브랜치: ${implTask?.branch ?? '(알 수 없음)'}`,
            'merge하면 데몬이 감지해 목표를 완료로 바꿉니다. 이미 merge했다면 merge 완료 표시를 누르세요.',
          ].join('\n'),
          outcome.runId,
        );
        return { goalId, status: 'ready_to_merge', prBranch };
      }
      const usedRounds = goal.fix_rounds;
      const maxRounds = getSettingNumber(db, 'rule_max_fix_rounds', MAX_FIX_ROUNDS);
      if (usedRounds < maxRounds) {
        db.prepare(`UPDATE goals SET fix_rounds = ? WHERE id = ?`).run(usedRounds + 1, goalId);
        const implTask = db
          .prepare(
            `SELECT plan_id, contract FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' ORDER BY id LIMIT 1`,
          )
          .get(goalId) as { plan_id: number | null; contract: string } | undefined;
        if (implTask) {
          const baseContract = parseJson<Record<string, unknown>>(implTask.contract);
          const findings = (review.findings ?? [])
            .map((finding) => finding.summary ?? '')
            .filter(Boolean);
          const fixContract = {
            ...(baseContract.ok ? baseContract.value : {}),
            spec:
              'Fix every review finding below in the existing implementation worktree, then commit.\n' +
              (findings.length ? findings.map((finding) => `- ${finding}`).join('\n') : '- See the latest review run.'),
            acceptance: 'Every review finding is addressed and the verify command passes.',
          };
          db.prepare(
            `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
             VALUES (?, ?, ?, 'fix', '리뷰 수정', ?, '[]', 'todo')`,
          ).run(goalId, implTask.plan_id, nextFixKey(db, goalId, 'FIX'), JSON.stringify(fixContract));
        }
      }
      const current = getGoal(db, goalId);
      const reason =
        usedRounds >= maxRounds
          ? [
              `리뷰 수정 라운드 상한에 닿았습니다 (${usedRounds}/${maxRounds}). 자동 수정은 더 만들지 않습니다.`,
              '남은 리뷰 지적:',
              ...(review.findings ?? []).map((finding) => `- ${finding.summary ?? ''}`),
              '결정할 것: PR을 직접 고칠지, 취소할지, 추가 지시를 적고 다시 시작해 리뷰부터 재검토할지입니다.',
            ].join('\n')
          : undefined;
      if (current) setGoalStatus(db, current, 'review_changes', { fixRounds: usedRounds, maxFixRounds: maxRounds, reason });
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
  const allTasks = db
    .prepare(
      `SELECT id, key, kind, title, contract, depends_on, status, attempts, version FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} ORDER BY id ASC`,
    )
    .all(goal.id) as Array<{
    id: number;
    key: string;
    kind: string;
    title: string;
    contract: string;
    depends_on: string;
    status: TaskStatus;
    attempts: number;
    version: number;
  }>;
  const tasks = allTasks.filter((task) => task.kind === kind);
  const claimedElsewhere = new Set<number>();
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  const verify = deps.verify ?? defaultVerify;
  const runOne = async (task: (typeof tasks)[number]): Promise<TaskStageResult | null> => {
    if (task.status === 'done') return null;
    if (task.status === 'failed' || task.status === 'cancelled') {
      return { ok: false };
    }
    if (!dependenciesDone(allTasks, task)) return null;
    if (task.attempts >= MAX_TASK_ATTEMPTS) {
      withTransaction(db, () => {
        db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '작업이 최대 시도 횟수를 넘었습니다. 추가 지시를 적고 다시 시작하거나 취소하세요.' });
      });
      return { ok: false };
    }
    const contractParsed = parseJson<{ verify_cmd: string; owned_paths?: string[]; merge_base?: boolean }>(task.contract);
    if (!contractParsed.ok) {
      insertEvent(db, {
        actorType: 'daemon',
        factoryId: goal.factory_id,
        goalId: goal.id,
        taskId: task.id,
        kind: 'error',
        message: `task contract is not valid JSON: ${contractParsed.error}`,
      });
      withTransaction(db, () => {
        db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '작업 계약 정보가 깨져 있습니다. 다시 시작하면 계획부터 확인합니다.' });
      });
      return { ok: false };
    }
    const contract = contractParsed.value;
    const claimed = db
      .prepare(
        `UPDATE tasks SET status = 'running', attempts = attempts + 1, started_at = datetime('now'), version = version + 1 WHERE id = ? AND status = ? AND version = ?`,
      )
      .run(task.id, task.status, task.version);
    if (Number(claimed.changes) !== 1) {
      const currentTask = db.prepare(`SELECT status FROM tasks WHERE id = ?`).get(task.id) as
        | { status: TaskStatus }
        | undefined;
      if (currentTask) task.status = currentTask.status;
      claimedElsewhere.add(task.id);
      return null;
    }
    task.attempts += 1;
    task.version += 1;
    task.status = 'running';
    const factoryId = goal.factory_id ?? '';
    let branch = branchName(factoryId, goal.id, `${task.key.toLowerCase()}-t${task.id}`);
    let worktreeRel = worktreePath(factoryId, goal.id, task.id);
    if (kind === 'verify' || kind === 'fix') {
      const impl = db
        .prepare(
          `SELECT branch, worktree_path FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND worktree_path IS NOT NULL ORDER BY id LIMIT 1`,
        )
        .get(goal.id) as { branch: string; worktree_path: string } | undefined;
      if (!impl) {
        db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '구현 작업의 worktree를 찾을 수 없어 검증/수정을 진행할 수 없습니다. 다시 시작하면 구현부터 확인합니다.' });
        return { ok: false };
      }
      branch = impl.branch;
      worktreeRel = impl.worktree_path;
    }
    let worktreeAbs = path.join(deps.workRoot, worktreeRel);
    ensureModuleBoundary(deps.workRoot);
    const repo = db
      .prepare(`SELECT default_branch, local_path FROM repos WHERE id = ?`)
      .get(goal.repo_id) as { default_branch: string; local_path: string | null };
    const repoRoot = repo.local_path ?? deps.repoRoot;
    if (kind === 'implement') {
      try {
        executeGit(buildFetchCommand(repoRoot));
        worktreeRel = availableWorktreePath(deps.workRoot, worktreeRel);
        worktreeAbs = path.join(deps.workRoot, worktreeRel);
        if (!fs.existsSync(path.join(worktreeAbs, '.git'))) {
          try {
            executeGit(buildWorktreeAddCommand(repoRoot, worktreeAbs, branch, repo.default_branch));
          } catch {
            try {
              executeGit(['git', '-C', repoRoot, 'worktree', 'prune']);
            } catch {}
            try {
              executeGit(['git', '-C', repoRoot, 'worktree', 'add', worktreeAbs, branch]);
            } catch {
              branch = `${branch}-r${Date.now().toString(36)}`;
              executeGit(buildWorktreeAddCommand(repoRoot, worktreeAbs, branch, repo.default_branch));
            }
          }
        }
      } catch (err) {
        insertEvent(db, {
          actorType: 'daemon',
          factoryId: goal.factory_id,
          goalId: goal.id,
          taskId: task.id,
          kind: 'error',
          message: `worktree setup failed: ${err instanceof Error ? err.message : 'git failed'}`,
        });
        db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate', { reason: `작업 공간(worktree)을 만들지 못했습니다. 레포 상태를 확인하고 다시 시작하세요.\n원인: ${err instanceof Error ? err.message : 'git failed'}` });
        return { ok: false };
      }
    }
    db.prepare(`UPDATE tasks SET worktree_path = ?, branch = ? WHERE id = ?`).run(
      worktreeRel,
      branch,
      task.id,
    );
    if (kind === 'implement') {
      const dependencyKeys = parseJson<string[]>(task.depends_on ?? '[]');
      const keys = dependencyKeys.ok && Array.isArray(dependencyKeys.value) ? dependencyKeys.value : [];
      if (keys.length > 0) {
        const dependencyRows = db
          .prepare(
            `SELECT key, branch FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' AND status = 'done'`,
          )
          .all(goal.id) as Array<{ key: string; branch: string | null }>;
        const byKey = new Map(dependencyRows.map((row) => [row.key, row.branch]));
        const missing = keys.filter((key) => !byKey.get(key));
        const merged = missing.length > 0
          ? { ok: false, error: `missing dependency branch: ${missing.join(', ')}` }
          : mergeBranchesIntoWorktree(
              db,
              deps,
              goal,
              worktreeAbs,
              keys.map((key) => byKey.get(key) as string).filter((depBranch) => depBranch !== branch),
            );
        if (!merged.ok) {
          insertEvent(db, {
            actorType: 'daemon',
            factoryId: goal.factory_id,
            goalId: goal.id,
            taskId: task.id,
            kind: 'error',
            message: `dependency branch merge failed for ${task.key}: ${merged.error ?? 'merge failed'}`,
          });
          withTransaction(db, () => {
            db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
            const current = getGoal(db, goal.id);
            if (current) {
              setGoalStatus(db, current, 'escalate', {
                reason: [
                  `선행 작업 결과를 ${task.key} 작업 공간에 합치지 못했습니다.`,
                  '이 작업은 선행 결과를 읽어야 해서, 합쳐지지 않은 상태로 시작하지 않고 멈췄습니다.',
                  '결정할 것: 충돌을 직접 해결한 뒤 다시 시작할지, 추가 지시를 적어 마스터가 조율하게 할지, 취소할지입니다.',
                ].join('\n'),
              });
            }
          });
          return { ok: false };
        }
      }
    }
    if (contract.merge_base && !startBaseMerge(executeGit, repoRoot, worktreeAbs, repo.default_branch)) {
      withTransaction(db, () => {
        db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '기본 브랜치를 작업 공간에 합치기 시작하지 못했습니다. 레포 상태를 확인하고 다시 시작하세요.' });
      });
      return { ok: false };
    }
    const knowledge = knowledgePrompt(db, goal.repo_id);
    const outcome = await runSession(db, deps, {
      goalId: goal.id,
      taskId: task.id,
      role: kind === 'fix' ? 'fix' : kind === 'verify' ? 'verify' : 'implement',
      factoryId,
      trigger: kind === 'fix' ? 'resume_fix' : 'start',
      prompt: [
        `${kind} task ${task.key}: ${task.title}`,
        '',
        `Goal: ${goal.title}`,
        goal.body,
        '',
        'Task contract:',
        task.contract,
        '',
        'Work only inside the current worktree. Commit your changes when done. Do not push or open a PR; the daemon handles delivery.',
        'Change only the files listed in owned_paths. If another file must change, call block and explain why instead of changing it. If an earlier attempt changed files outside owned_paths, restore them to the base branch and commit.',
        knowledge,
        goalHistorySummary(db, goal.id),
        'Discuss with the master and other agents through the factory record: record assumptions with record_assumption, look up past decisions with lookup_decisions, and report progress with report_progress. If you are blocked on a decision another agent or the master can resolve, call block with the specific question instead of guessing or stopping silently.',
        restartInstructionPrompt(db, goal.id),
      ].filter(Boolean).join('\n'),
      cwd: worktreeAbs,
    });
    if (isDeferredOutcome(outcome)) {
      db.prepare(
        `UPDATE tasks SET status = 'todo', attempts = MAX(attempts - 1, 0), version = version + 1 WHERE id = ? AND status = 'running'`,
      ).run(task.id);
      task.status = 'todo';
      task.attempts = Math.max(task.attempts - 1, 0);
      return { ok: false };
    }
    if (!outcome.accountOk) {
      db.prepare(
        `UPDATE tasks SET status = 'todo', version = version + 1 WHERE id = ? AND status = 'running'`,
      ).run(task.id);
      task.status = 'todo';
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'account_mismatch');
      return { ok: false };
    }
    if (outcome.limited) {
      db.prepare(
        `UPDATE tasks SET status = 'todo', version = version + 1 WHERE id = ? AND status = 'running'`,
      ).run(task.id);
      task.status = 'todo';
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'limit');
      return { ok: false };
    }
    const openBlock = db
      .prepare(`SELECT id FROM blocks WHERE task_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`)
      .get(task.id) as { id: number } | undefined;
    if (openBlock) {
      db.prepare(
        `UPDATE tasks SET status = 'blocked', version = version + 1 WHERE id = ? AND status = 'running'`,
      ).run(task.id);
      task.status = 'blocked';
      return { ok: false };
    }
    if (outcome.error) {
      withTransaction(db, () => {
        db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
        const current = getGoal(db, goal.id);
        if (current) setGoalStatus(db, current, 'escalate', { reason: '작업 세션이 실패했습니다. 다시 시작하면 이 작업부터 재시도합니다.' });
      });
      return { ok: false };
    }
    const statusAtVerify = getGoal(db, goal.id)?.status;
    const verifyStopper = new AbortController();
    const verifyTimer = setInterval(() => {
      if (stopRequested(db, goal.id, statusAtVerify)) verifyStopper.abort();
    }, STOP_POLL_MS);
    const verified = await Promise.resolve(verify(contract.verify_cmd, worktreeAbs, verifyStopper.signal)).finally(() =>
      clearInterval(verifyTimer),
    );
    if (verifyStopper.signal.aborted) {
      db.prepare(
        `UPDATE tasks SET status = 'todo', attempts = MAX(attempts - 1, 0), version = version + 1 WHERE id = ? AND status = 'running'`,
      ).run(task.id);
      task.status = 'todo';
      return { ok: false };
    }
    let headOk = false;
    try {
      executeGit(['git', '-C', worktreeAbs, 'rev-parse', 'HEAD']);
      headOk = true;
    } catch {
      headOk = false;
    }
    if (verified && headOk && kind !== 'verify') {
      const gitOutput = deps.gitOutput ?? defaultGitOutput;
      let uncommitted = '';
      let ahead = -1;
      try {
        uncommitted = gitOutput(['git', '-C', worktreeAbs, 'status', '--porcelain']).trim();
        ahead = Number(
          gitOutput([
            'git',
            '-C',
            worktreeAbs,
            'rev-list',
            '--count',
            `origin/${repo.default_branch}..HEAD`,
          ]).trim(),
        );
      } catch {
        uncommitted = '';
        ahead = -1;
      }
      if (uncommitted && !hasConflictMarkers(gitOutput, worktreeAbs)) {
        try {
          executeGit(['git', '-C', worktreeAbs, 'add', '-A']);
          executeGit(['git', '-C', worktreeAbs, 'commit', '-m', task.title]);
          uncommitted = '';
          ahead = Number(
            gitOutput([
              'git',
              '-C',
              worktreeAbs,
              'rev-list',
              '--count',
              `origin/${repo.default_branch}..HEAD`,
            ]).trim(),
          );
        } catch {}
      }
      if (uncommitted || ahead === 0) {
        const reason = uncommitted
          ? '구현 세션이 커밋하지 않은 변경을 남겼습니다. 개입함에서 다시 시작하면 같은 worktree에서 커밋부터 마무리합니다.'
          : '구현 브랜치에 기본 브랜치보다 앞선 커밋이 없습니다. 개입함에서 다시 시작하면 구현부터 다시 확인합니다.';
        insertEvent(db, {
          actorType: 'daemon',
          factoryId: goal.factory_id,
          goalId: goal.id,
          taskId: task.id,
          kind: 'error',
          message: uncommitted
            ? `uncommitted changes left in worktree: ${uncommitted.split('\n').slice(0, 5).join('; ')}`
            : `no commits ahead of origin/${repo.default_branch} on ${branch}`,
        });
        withTransaction(db, () => {
          db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
          const current = getGoal(db, goal.id);
          if (current) setGoalStatus(db, current, 'escalate', { reason });
        });
        return { ok: false };
      }
    }
    const gateMode = planGateMode(db);
    if (verified && headOk && kind !== 'verify' && gateMode !== 'off' && contract.owned_paths?.length) {
      const dependsOn = parseJson<string[]>(task.depends_on ?? '[]');
      const mergedBranches = (dependsOn.ok ? dependsOn.value : [])
        .map((key) => (db
          .prepare(`SELECT branch FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND key = ?`)
          .get(goal.id, key) as { branch: string | null } | undefined)?.branch)
        .filter((dependency): dependency is string => Boolean(dependency) && dependency !== branch);
      const ownedPaths = kind === 'implement'
        ? contract.owned_paths
        : (db
            .prepare(`SELECT contract FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement'`)
            .all(goal.id) as Array<{ contract: string }>)
            .flatMap((row) => {
              const parsed = parseJson<{ owned_paths?: string[] }>(row.contract);
              return parsed.ok ? (parsed.value.owned_paths ?? []) : [];
            });
      let outside: string[] = [];
      try {
        outside = changedOutsideScope(deps.gitOutput ?? defaultGitOutput, worktreeAbs, repo.default_branch, ownedPaths, mergedBranches);
      } catch (err) {
        insertEvent(db, {
          actorType: 'daemon',
          factoryId: goal.factory_id,
          goalId: goal.id,
          taskId: task.id,
          kind: 'scope',
          message: `scope check skipped: ${err instanceof Error ? err.message : 'git failed'}`,
        });
      }
      if (outside.length > 0) {
        insertEvent(db, {
          actorType: 'daemon',
          factoryId: goal.factory_id,
          goalId: goal.id,
          taskId: task.id,
          kind: 'scope',
          message: `changed files outside owned_paths: ${outside.slice(0, 20).join(', ')}`,
        });
        if (kind === 'implement' && gateMode === 'enforce' && !scopeAllowedByOwner(db, goal.id)) {
          withTransaction(db, () => {
            db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
            const current = getGoal(db, goal.id);
            if (current) {
              setGoalStatus(db, current, 'escalate', {
                reason: [
                  `작업 ${task.key}가 계획에 없는 파일을 바꿔서 멈췄습니다.`,
                  ...outside.slice(0, 20).map((file) => `- ${file}`),
                  ...(outside.length > 20 ? [`- 그 밖에 ${outside.length - 20}개`] : []),
                  `결정할 것: 이 파일들을 기본 브랜치 상태로 되돌리게 하려면 그대로 다시 시작하세요. 이 목표에서 범위 밖 변경을 허용하려면 입력란에 "${SCOPE_ALLOW_ANSWER}"이라고 적고 다시 시작하세요.`,
                ].join('\n'),
              });
            }
          });
          return { ok: false };
        }
      }
    }
    if (verified && headOk) {
      db.prepare(`UPDATE tasks SET status = 'done', finished_at = datetime('now'), version = version + 1 WHERE id = ?`).run(
        task.id,
      );
      task.status = 'done';
      recordGoalMessage(db, {
        goalId: goal.id,
        author: 'agent',
        kind: 'task_done',
        body: `작업 ${task.key} ${task.title} 완료. 검증 통과.`,
        taskId: task.id,
        runId: outcome.runId,
      });
      return null;
    }
    withTransaction(db, () => {
      db.prepare(`UPDATE tasks SET status = 'failed', version = version + 1 WHERE id = ?`).run(task.id);
      const current = getGoal(db, goal.id);
      if (current) setGoalStatus(db, current, 'escalate', { reason: '작업 검증 명령이 실패했습니다. 다시 시작하면 이 작업부터 재시도합니다.' });
    });
    return { ok: false };
  };
  for (;;) {
    const ready = tasks.filter(
      (task) => !claimedElsewhere.has(task.id) && (task.status === 'todo' || task.status === 'running') && dependenciesDone(allTasks, task),
    );
    if (ready.length === 0) break;
    const results = await Promise.all(ready.map((task) => runOne(task)));
    const failed = results.find((result) => result !== null && !result.ok);
    if (failed) return failed;
  }
  const remainingRows = db
    .prepare(
      `SELECT key, status, depends_on FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = ? AND status != 'done' ORDER BY id`,
    )
    .all(goal.id, kind) as Array<{ key: string; status: string; depends_on: string }>;
  if (remainingRows.length > 0) {
    const stuck = remainingRows.filter(
      (row) => row.status === 'todo' || row.status === 'running',
    );
    const current = getGoal(db, goal.id);
    if (
      claimedElsewhere.size === 0 &&
      stuck.length > 0 &&
      stuck.length === remainingRows.length &&
      current &&
      (current.status === 'running' || current.status === 'fixing')
    ) {
      const detail = stuck
        .map((row) => `${row.key} (의존: ${row.depends_on})`)
        .join(', ');
      setGoalStatus(db, current, 'escalate', {
        reason: `실행할 수 있는 작업이 없어 멈췄습니다. 남은 작업의 의존성이 완료되지 않았거나 없습니다: ${detail}. 계획을 확인하고 다시 시작하거나 취소하세요.`,
      });
    }
  }
  return { ok: remainingRows.length === 0 };
}

export function buildPrPayload(
  db: DatabaseSync,
  deps: LoopDeps,
  goal: GoalRow,
): { ok: boolean; branch: string; title: string; body: string; pushCommand: string[]; prCommand: string[]; error?: string } {
  const task = db
    .prepare(`SELECT branch FROM tasks WHERE goal_id = ? ${LATEST_PLAN_TASKS_SQL} AND kind = 'implement' ORDER BY id LIMIT 1`)
    .get(goal.id) as { branch: string | null } | undefined;
  const branch = task?.branch ?? '';
  const factoryId = goal.factory_id ?? '';
  const branchCheck = validateBranchForPush(branch, factoryId, goal.id);
  if (!branchCheck.ok) return { ok: false, branch, title: '', body: '', pushCommand: [], prCommand: [], error: `브랜치 이름이 규칙에 맞지 않습니다: ${branch}` };
  const existing = db
    .prepare(`SELECT ref FROM artifacts WHERE goal_id = ? AND kind = 'pr' ORDER BY id LIMIT 1`)
    .get(goal.id) as { ref: string } | undefined;
  if (existing) {
    return { ok: true, branch, title: goal.title, body: '', pushCommand: [], prCommand: [] };
  }
  const repo = db
    .prepare(`SELECT name, default_branch, local_path FROM repos WHERE id = ?`)
    .get(goal.repo_id) as { name: string; default_branch: string; local_path: string | null };
  const title = goal.title;
  const body = `Goal ${goal.id}: ${goal.title}\nBranch: ${branch}\nBase: ${repo.default_branch}`;
  const pushCommand = buildPushCommand(branch, 'daemon', repo.local_path ?? deps.repoRoot);
  const prCommand = buildPrCreateCommand(title, body, repo.default_branch, 'daemon', repo.name, branch);
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  let prRef = `pr:${branch}`;
  try {
    executeGit(pushCommand);
    if (deps.gitOutput || !deps.executeGit) {
      const output = (deps.gitOutput ?? defaultGitOutput)(prCommand);
      const url = output.trim().split('\n').find((line) => /^https?:\/\//.test(line.trim()));
      if (url) prRef = url.trim();
    } else {
      executeGit(prCommand);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'push or pr create failed';
    if (/already exists/i.test(message)) {
      let prUrl = `pr:${branch}`;
      try {
        const view = (deps.gitOutput ?? defaultGitOutput)([
          'gh', 'pr', 'view', branch, '-R', repo.name, '--json', 'url', '--jq', '.url',
        ]);
        const url = view.trim().split('\n').find((line) => /^https?:\/\//.test(line.trim()));
        if (url) prUrl = url.trim();
      } catch {
        prUrl = `pr:${branch}`;
      }
      db.prepare(`INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (?, 'pr', ?, ?)`).run(
        goal.id,
        prUrl,
        title,
      );
      return { ok: true, branch, title, body, pushCommand, prCommand };
    }
    insertEvent(db, {
      actorType: 'daemon',
      factoryId,
      goalId: goal.id,
      kind: 'error',
      message: `push/pr failed for ${branch}: ${message}`,
      data: { pushCommand: pushCommand.join(' '), prCommand: prCommand.join(' ') },
    });
    return { ok: false, branch, title, body, pushCommand, prCommand, error: message };
  }
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (?, 'branch', ?, ?)`,
    ).run(goal.id, branch, title);
    db.prepare(`INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (?, 'pr', ?, ?)`).run(
      goal.id,
      prRef,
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
      data: { title, body, base: repo.default_branch, url: /^https?:\/\//.test(prRef) ? prRef : null },
    });
  });
  return { ok: true, branch, title, body, pushCommand, prCommand };
}
