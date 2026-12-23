import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, getSchemaVersion, withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL, applyPendingMigrations } from '../shared/db.ts';
import { getSetting, getSettingBoolean, DAEMON_POLL_MS_KEY } from '../shared/settings.ts';
import { ACTIVE_GOAL_STATUSES } from '../shared/types.ts';
import type { SdkQueryFactory, ResultLike, LoopDeps } from './sessions.ts';
import { buildProductionLoopDeps } from './sdk.ts';
import { archiveEligibleRuns, transcriptQuota } from './archive.ts';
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
  recordGoalMessage,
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
  waitingHumanPrompt,
  deriveRetryTarget,
} from './core.ts';
import type { ToolCall, GoalRow, DaemonOptions } from './core.ts';
import { runDueSchedules } from './schedules.ts';
import { runGoalStep, runTaskStage, buildPrPayload } from './stages.ts';
import { runSession, isDeferredOutcome, GOAL_BUDGET_REASON } from './runsession.ts';
import type { TaskStageResult } from './stages.ts';
import { resumeInterrupted, probeLimitedGoals, drainBlocks, checkMergeReadyGoals } from './loopops.ts';

export interface LoopSummary {
  dispatched: number;
  skipped: number;
  advanced: number;
  readyToMerge: number;
  waitingHuman: number;
  limited: number;
  failed: number;
}

export const GOAL_ADMIT_MS = 5000;
export const GOAL_REVISIT_MS = 30000;
export const PR_CHECK_MS = 60000;
export const GOAL_ADMIT_WINDOW_MS = 30 * 60 * 1000;

function applyIdleControls(db: DatabaseSync, summary: LoopSummary, busy: ReadonlyMap<number, unknown>): void {
  const controlled = db
    .prepare(`SELECT DISTINCT goal_id AS id FROM controls WHERE applied_at IS NULL AND goal_id IS NOT NULL`)
    .all() as Array<{ id: number }>;
  for (const row of controlled) {
    if (busy.has(row.id)) continue;
    const goal = getGoal(db, row.id);
    if (goal && ACTIVE_GOAL_STATUSES.includes(goal.status)) continue;
    const controls = applyPendingControls(db, row.id);
    if (controls.paused) summary.waitingHuman += 1;
    if (controls.cancelled) summary.failed += 1;
  }
}

async function advanceGoal(db: DatabaseSync, deps: LoopDeps, goalId: number, summary: LoopSummary): Promise<void> {
  try {
    const before = applyPendingControls(db, goalId);
    if (before.cancelled || before.paused) {
      if (before.cancelled) summary.failed += 1;
      else summary.waitingHuman += 1;
      return;
    }
    const result = await runGoalStep(db, deps, goalId);
    summary.advanced += 1;
    applyPendingFactoryControls(db);
    const after = applyPendingControls(db, goalId);
    if (after.cancelled || after.paused) {
      if (after.cancelled) summary.failed += 1;
      else summary.waitingHuman += 1;
      return;
    }
    if (result.status === 'ready_to_merge') summary.readyToMerge += 1;
    else if (result.status === 'waiting_human' || result.status === 'paused') summary.waitingHuman += 1;
    else if (result.status === 'limited') summary.limited += 1;
    else if (result.status === 'failed') summary.failed += 1;
    await drainBlocks(db, deps, goalId);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'loop step failed';
    const current = getGoal(db, goalId);
    if (current) setGoalStatus(db, current, 'retry_exceeded');
    insertEvent(db, {
      actorType: 'daemon',
      goalId,
      kind: 'error',
      message: `loop step failed: ${message}`,
    });
    summary.failed += 1;
  }
}

interface OwnerComment {
  id: number;
  goal_id: number;
  body: string;
  factory_id: string;
  master_session_id: string | null;
  title: string;
  goal_body: string;
  status: string;
  local_path: string | null;
}

function pendingOwnerComments(db: DatabaseSync): OwnerComment[] {
  return db
    .prepare(
      `SELECT c.id, c.goal_id, c.body, g.factory_id, g.master_session_id, g.title, g.body AS goal_body, g.status, r.local_path
         FROM goal_comments c JOIN goals g ON g.id = c.goal_id JOIN repos r ON r.id = g.repo_id
        WHERE c.author = 'human' AND c.answered_at IS NULL AND g.factory_id IS NOT NULL
        ORDER BY c.id ASC LIMIT 5`,
    )
    .all() as unknown as OwnerComment[];
}

async function answerOwnerComment(db: DatabaseSync, deps: LoopDeps, comment: OwnerComment): Promise<boolean> {
  const outcome = await runSession(db, deps, {
    goalId: comment.goal_id,
    taskId: null,
    role: 'planner',
    master: true,
    factoryId: comment.factory_id,
    trigger: 'resume_answer',
    prompt: [
      `You are the master session coordinating goal ${comment.goal_id}: ${comment.title}`,
      comment.goal_body,
      `Current goal status: ${comment.status}`,
      '',
      'The owner left a comment on the execution record:',
      comment.body,
      '',
      'Reply to the owner in Korean, briefly. Do not implement anything yourself.',
      'State explicitly how this feedback changes the next judgment or work, or why it does not. The owner must be able to see the reflection, not just an acknowledgement.',
      'If the comment asks for a change to work that already exists (status reviewing, fixing, or ready_to_merge), you must also call master_decision with action "retry" and a concrete instruction for a fix task that includes the file and the requested change. The daemon creates the fix task and moves the goal back to fixing; your reply alone does not change anything.',
      'If the comment is only a question or asks for no change, do not call master_decision. If the goal is already done or cancelled, say a new goal is needed instead of promising a fix.',
      'If the goal status is plan_review and the comment asks to change the plan or its scope, you must call master_decision with action "retry" and an instruction describing the corrected plan. The daemon rejects the current plan and replans; your reply alone does not change the plan.',
    ].join('\n'),
    cwd: comment.local_path ?? deps.repoRoot,
    sessionId: comment.master_session_id ?? undefined,
  });
  if (outcome.blockedUnit === 'goal_budget') {
    withTransaction(db, () => {
      db.prepare(
        `INSERT INTO goal_comments (goal_id, author, body, run_id, answered_at) VALUES (?, 'master', ?, NULL, datetime('now'))`,
      ).run(comment.goal_id, `${GOAL_BUDGET_REASON}. 예산을 올린 뒤 코멘트를 다시 남겨주세요. 이번 코멘트는 처리하지 못했습니다.`);
      db.prepare(`UPDATE goal_comments SET answered_at = datetime('now') WHERE id = ?`).run(comment.id);
    });
    return false;
  }
  if (isDeferredOutcome(outcome) || outcome.limited) return false;
  const decision = outcome.toolCalls.find((c) => c.name === 'master_decision')?.input as
    | { action?: string; instruction?: string }
    | undefined;
  let reply = outcome.result?.result?.trim() || outcome.error || '답변을 만들지 못했습니다.';
  withTransaction(db, () => {
    if (outcome.sessionId) {
      db.prepare(`UPDATE goals SET master_session_id = ? WHERE id = ?`).run(
        outcome.sessionId,
        comment.goal_id,
      );
    }
    if (decision?.action === 'retry' && decision.instruction?.trim() && comment.status === 'plan_review') {
      const goal = getGoal(db, comment.goal_id);
      if (goal) {
        db.prepare(`UPDATE plans SET status = 'rejected' WHERE goal_id = ? AND status = 'proposed'`).run(comment.goal_id);
        db.prepare(`UPDATE human_requests SET status = 'cancelled' WHERE goal_id = ? AND kind = 'plan_approval' AND status = 'open'`).run(comment.goal_id);
        db.prepare(
          `INSERT INTO human_requests (goal_id, kind, prompt, status, answer) VALUES (?, 'question', '소유자 댓글로 재계획', 'answered', ?)`,
        ).run(comment.goal_id, decision.instruction.trim());
        const moved = setGoalStatus(db, goal, 'reject');
        if (moved.ok) reply += '\n\n기존 계획을 거절하고 댓글 지시대로 다시 계획합니다.';
      }
    } else if (decision?.action === 'retry' && decision.instruction?.trim()) {
      const goal = getGoal(db, comment.goal_id);
      const impl = db
        .prepare(
          `SELECT plan_id, contract FROM tasks WHERE goal_id = ? AND kind = 'implement' ORDER BY id LIMIT 1`,
        )
        .get(comment.goal_id) as { plan_id: number | null; contract: string } | undefined;
      if (goal && impl) {
        const baseContract = parseJson<Record<string, unknown>>(impl.contract);
        const fixContract = {
          ...(baseContract.ok ? baseContract.value : {}),
          spec:
            'Apply the owner comment below in the existing implementation worktree, then commit.\n' +
            `Owner comment: ${comment.body}\n` +
            `Master instruction: ${decision.instruction.trim()}`,
          acceptance: 'The owner comment is addressed and the verify command passes.',
        };
        const fixRows = db
          .prepare(`SELECT key FROM tasks WHERE goal_id = ? AND kind = 'fix'`)
          .all(comment.goal_id) as Array<{ key: string }>;
        const taken = new Set(fixRows.map((row) => row.key));
        let n = fixRows.length + 1;
        while (taken.has(`FIXO${n}`)) n += 1;
        const fixKey = `FIXO${n}`;
        const moved = setGoalStatus(db, goal, 'owner_fix');
        if (moved.ok) {
          db.prepare(
            `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
             VALUES (?, ?, ?, 'fix', '소유자 코멘트 수정', ?, '[]', 'todo')`,
          ).run(comment.goal_id, impl.plan_id, fixKey, JSON.stringify(fixContract));
          insertEvent(db, {
            actorType: 'daemon',
            runId: outcome.runId,
            factoryId: comment.factory_id,
            goalId: comment.goal_id,
            kind: 'owner_comment_fix',
            message: `owner comment ${comment.id} created fix task ${fixKey}: ${decision.instruction.trim()}`,
          });
          reply += `\n\n수정 작업 ${fixKey}를 만들었고 목표를 수정 단계로 되돌렸습니다. 수정 후 리뷰를 다시 거쳐 PR에 반영됩니다.`;
        } else {
          reply += `\n\n다만 지금 상태(${goal.status})에서는 수정 작업을 만들 수 없어, 이번 코멘트로 코드가 바뀌지는 않습니다.`;
        }
      } else {
        reply += '\n\n다만 구현 작업 기록이 없어 수정 작업을 만들지 못했습니다.';
      }
    }
    db.prepare(
      `INSERT INTO goal_comments (goal_id, author, body, run_id, answered_at) VALUES (?, 'master', ?, ?, datetime('now'))`,
    ).run(comment.goal_id, reply, outcome.runId);
    db.prepare(`UPDATE goal_comments SET answered_at = datetime('now') WHERE id = ?`).run(comment.id);
  });
  return true;
}

async function runGoals(db: DatabaseSync, deps: LoopDeps, summary: LoopSummary): Promise<void> {
  const openedAt = Date.now();
  const running = new Map<number, Promise<void>>();
  const startedAt = new Map<number, number>();
  const commentTriedAt = new Map<number, number>();
  let answered = false;
  const answer = async (comment: OwnerComment): Promise<void> => {
    try {
      if (await answerOwnerComment(db, deps, comment)) {
        answered = true;
        startedAt.delete(comment.goal_id);
      }
    } catch (err) {
      insertEvent(db, {
        actorType: 'daemon',
        goalId: comment.goal_id,
        kind: 'error',
        message: `comment ${comment.id} failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      });
    }
  };
  let prCheckedAt = openedAt;
  let prCheck: Promise<unknown> | null = null;
  const checkPrs = (): void => {
    if (!deps.viewPr || prCheck || Date.now() - prCheckedAt < PR_CHECK_MS) return;
    prCheckedAt = Date.now();
    prCheck = checkMergeReadyGoals(db, deps)
      .catch((err: unknown) =>
        insertEvent(db, { actorType: 'daemon', kind: 'error', message: `pr check failed: ${err instanceof Error ? err.message : 'unknown error'}` }),
      )
      .finally(() => {
        prCheck = null;
      });
  };
  const admit = (): void => {
    answered = false;
    applyPendingFactoryControls(db);
    applyIdleControls(db, summary, running);
    runDueSchedules(db);
    const dispatched = dispatchQueuedGoals(db);
    summary.dispatched += dispatched.dispatched;
    summary.skipped += dispatched.skipped;
    for (const comment of pendingOwnerComments(db)) {
      if (running.has(comment.goal_id)) continue;
      const tried = commentTriedAt.get(comment.id);
      if (tried !== undefined && Date.now() - tried < GOAL_REVISIT_MS) continue;
      commentTriedAt.set(comment.id, Date.now());
      running.set(comment.goal_id, answer(comment).finally(() => running.delete(comment.goal_id)));
    }
    const active = db
      .prepare(
        `SELECT id FROM goals WHERE status IN (${ACTIVE_GOAL_STATUS_SQL}) OR (status = 'queued' AND factory_id IS NOT NULL) ORDER BY priority DESC, id ASC`,
      )
      .all() as Array<{ id: number }>;
    for (const { id } of active) {
      if (running.has(id)) continue;
      const last = startedAt.get(id);
      if (last !== undefined && Date.now() - last < GOAL_REVISIT_MS) continue;
      startedAt.set(id, Date.now());
      running.set(id, advanceGoal(db, deps, id, summary).finally(() => running.delete(id)));
    }
  };
  admit();
  while (running.size > 0) {
    let timer: NodeJS.Timeout | undefined;
    const tick = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, GOAL_ADMIT_MS);
    });
    await Promise.race([...running.values(), tick]);
    clearTimeout(timer);
    checkPrs();
    if ((running.size > 0 || answered) && Date.now() - openedAt < GOAL_ADMIT_WINDOW_MS) admit();
  }
  if (prCheck) await prCheck;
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
  db.prepare(
    `UPDATE decisions SET status = 'active' WHERE source = 'assumption' AND status = 'pending_review'`,
  ).run();
  db.prepare(
    `DELETE FROM repos WHERE name LIKE '%/ai-factory'
      AND NOT EXISTS (SELECT 1 FROM goals WHERE goals.repo_id = repos.id)`,
  ).run();
  await resumeInterrupted(db, deps);
  await probeLimitedGoals(db, deps);
  ensureFactories(db, deps.expectedAccount.claudeAccountId);
  const waiting = db
    .prepare(
      `SELECT g.id FROM goals g WHERE g.status = 'waiting_human'
        AND NOT EXISTS (SELECT 1 FROM human_requests hr WHERE hr.goal_id = g.id AND hr.status = 'open')`,
    )
    .all() as Array<{ id: number }>;
  for (const goal of waiting) {
    db.prepare(`INSERT INTO human_requests (goal_id, kind, prompt) VALUES (?, 'question', ?)`).run(
      goal.id,
      waitingHumanPrompt(db, goal.id),
    );
  }
  const generic = db
    .prepare(
      `SELECT hr.id, hr.goal_id FROM human_requests hr JOIN goals g ON g.id = hr.goal_id
        WHERE hr.status = 'open' AND hr.kind = 'question' AND g.status = 'waiting_human'
          AND (hr.prompt LIKE '사람 확인이 필요합니다.%' OR (hr.prompt LIKE '%작업이 멈춰서 사람 확인이 필요합니다.%' AND hr.prompt NOT LIKE '%최근 기록:%'))`,
    )
    .all() as Array<{ id: number; goal_id: number }>;
  for (const request of generic) {
    db.prepare(`UPDATE human_requests SET prompt = ? WHERE id = ?`).run(
      waitingHumanPrompt(db, request.goal_id),
      request.id,
    );
  }
  for (const comment of pendingOwnerComments(db)) await answerOwnerComment(db, deps, comment);
  const openBlocks = db
    .prepare(
      `SELECT b.id, b.task_id, b.goal_id, b.topic, b.detail, g.factory_id, g.master_session_id, g.title, g.body AS goal_body, r.local_path
         FROM blocks b JOIN goals g ON g.id = b.goal_id JOIN repos r ON r.id = g.repo_id
        WHERE b.status = 'open' AND g.factory_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.goal_id = g.id AND e.kind = 'master_block' AND e.message LIKE 'block ' || b.id || ':%')
        ORDER BY b.id ASC LIMIT 3`,
    )
    .all() as Array<{ id: number; task_id: number; goal_id: number; topic: string; detail: string; factory_id: string; master_session_id: string | null; title: string; goal_body: string; local_path: string | null }>;
  for (const block of openBlocks) {
    const outcome = await runSession(db, deps, {
      goalId: block.goal_id,
      taskId: null,
      role: 'planner',
      master: true,
      factoryId: block.factory_id,
      trigger: 'resume_answer',
      prompt: [
        `You are the master session coordinating goal ${block.goal_id}: ${block.title}`,
        block.goal_body,
        '',
        `A subagent is blocked on topic "${block.topic}":`,
        block.detail,
        '',
        'Discuss and decide from the goal, the repository, and the recorded history. If you can resolve it, call master_decision with action "retry" and a concrete instruction the blocked agent can follow. Only if it needs the owner preference, cost, or an irreversible choice, call master_decision with action "ask_human" and a specific Korean question.',
      ].join('\n'),
      cwd: block.local_path ?? deps.repoRoot,
      sessionId: block.master_session_id ?? undefined,
    });
    if (isDeferredOutcome(outcome) || outcome.limited) continue;
    const decision = outcome.toolCalls.find((c) => c.name === 'master_decision')?.input as { action?: string; instruction?: string; question?: string } | undefined;
    withTransaction(db, () => {
      if (outcome.sessionId) db.prepare(`UPDATE goals SET master_session_id = ? WHERE id = ?`).run(outcome.sessionId, block.goal_id);
      insertEvent(db, { actorType: 'daemon', runId: outcome.runId, factoryId: block.factory_id, goalId: block.goal_id, kind: 'master_block', message: `block ${block.id}: ${decision?.action ?? 'none'}` });
      if (decision?.action === 'retry' && decision.instruction?.trim()) {
        const decisionRow = db.prepare(`INSERT INTO decisions (goal_id, task_id, topic, choice, rationale, source, status, reversible, run_id) VALUES (?, ?, ?, ?, ?, 'planner', 'active', 1, ?)`).run(block.goal_id, block.task_id, block.topic, decision.instruction.trim(), 'master resolved blocked agent question', outcome.runId);
        db.prepare(`UPDATE blocks SET status = 'resolved', resolved_by = 'planner', resolved_run_id = ?, decision_id = ?, resolved_at = datetime('now') WHERE id = ?`).run(outcome.runId, Number(decisionRow.lastInsertRowid), block.id);
        db.prepare(`UPDATE tasks SET status = 'todo', version = version + 1 WHERE id = ? AND status = 'blocked'`).run(block.task_id);
        recordGoalMessage(db, { goalId: block.goal_id, author: 'master', kind: 'block_resolved', body: `막힌 작업 상의 해결 (${block.topic}): ${decision.instruction.trim()}`, taskId: block.task_id, runId: outcome.runId });
      } else if (decision?.action === 'ask_human' && decision.question?.trim()) {
        db.prepare(`UPDATE blocks SET status = 'escalated' WHERE id = ?`).run(block.id);
        db.prepare(`INSERT INTO human_requests (goal_id, kind, prompt, status) VALUES (?, 'question', ?, 'open')`).run(block.goal_id, decision.question.trim());
      }
    });
  }
  const staleWorktreeRequests = db
    .prepare(
      `SELECT hr.id, hr.goal_id FROM human_requests hr JOIN goals g ON g.id = hr.goal_id
        WHERE hr.status = 'open' AND hr.kind = 'question' AND g.status = 'waiting_human'
          AND hr.prompt LIKE '%작업 공간(worktree)을 만들지 못했습니다%'
          AND (SELECT COUNT(*) FROM events e WHERE e.goal_id = g.id AND e.kind = 'worktree_auto_recovery'
                AND e.ts > datetime('now', '-1 hour')) < 3
        ORDER BY hr.id ASC LIMIT 3`,
    )
    .all() as Array<{ id: number; goal_id: number }>;
  for (const request of staleWorktreeRequests) {
    const goal = getGoal(db, request.goal_id);
    if (!goal || goal.status !== 'waiting_human') continue;
    insertEvent(db, {
      actorType: 'daemon',
      factoryId: goal.factory_id,
      goalId: request.goal_id,
      kind: 'worktree_auto_recovery',
      message: `request ${request.id}: auto retry, existing worktree path is renamed or reused`,
    });
    db.prepare(
      `UPDATE human_requests SET status = 'answered', answer = ?, answered_at = datetime('now') WHERE id = ? AND status = 'open'`,
    ).run('데몬 자동 복구: 기존 worktree 경로가 있으면 재사용하고, 충돌하면 새 경로로 다시 시작합니다.', request.id);
    setGoalStatus(db, goal, 'answer', { resumeTo: deriveRetryTarget(db, goal, {}) });
  }
  const triageRequests = !getSettingBoolean(db, 'rule_master_auto_resolve', true) ? [] : db
    .prepare(
      `SELECT hr.id, hr.goal_id, hr.prompt, g.factory_id, g.master_session_id, g.title, g.body AS goal_body, r.local_path
         FROM human_requests hr JOIN goals g ON g.id = hr.goal_id JOIN repos r ON r.id = g.repo_id
        WHERE hr.status = 'open' AND hr.kind = 'question' AND g.status = 'waiting_human'
          AND g.factory_id IS NOT NULL
          AND hr.prompt NOT LIKE '%리뷰 수정 라운드 상한에 닿았습니다%'
          AND hr.prompt NOT LIKE '%결정할 것: 고치는 방법을 적고 다시 시작할지%'
          AND hr.prompt NOT LIKE '%merge 없이 닫혔다%'
          AND hr.prompt NOT LIKE '%${GOAL_BUDGET_REASON}%'
          AND (SELECT COUNT(*) FROM events e WHERE e.goal_id = g.id AND e.kind = 'master_triage'
                AND e.message LIKE 'request %: retry' AND e.ts > datetime('now', '-1 hour')) < 3
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.goal_id = g.id AND e.kind = 'master_triage' AND e.message LIKE 'request ' || hr.id || ':%')
        ORDER BY hr.id ASC LIMIT 3`,
    )
    .all() as Array<{
    id: number;
    goal_id: number;
    prompt: string;
    factory_id: string;
    master_session_id: string | null;
    title: string;
    goal_body: string;
    local_path: string | null;
  }>;
  for (const request of triageRequests) {
    const outcome = await runSession(db, deps, {
      goalId: request.goal_id,
      taskId: null,
      role: 'planner',
      master: true,
      factoryId: request.factory_id,
      trigger: 'resume_answer',
      prompt: [
        `You are the master session coordinating goal ${request.goal_id}: ${request.title}`,
        request.goal_body,
        '',
        'Work stalled and the system was about to ask the owner:',
        request.prompt,
        '',
        'Decide first. The owner wants minimal dependence, not zero questions.',
        'If you can resolve this yourself (retry with a concrete instruction, choose a reasonable default, re-split work), call master_decision with action "retry" and the instruction.',
        'Only when the owner truly must decide (preference, cost, irreversible choice, missing information only they have), call master_decision with action "ask_human" and one specific question in Korean stating what they must decide and why.',
        'Do not implement anything yourself.',
      ].join('\n'),
      cwd: request.local_path ?? deps.repoRoot,
      sessionId: request.master_session_id ?? undefined,
    });
    if (outcome.sessionId) {
      db.prepare(`UPDATE goals SET master_session_id = ? WHERE id = ?`).run(
        outcome.sessionId,
        request.goal_id,
      );
    }
    const decision = outcome.toolCalls.find((c) => c.name === 'master_decision')?.input as
      | { action?: string; instruction?: string; question?: string }
      | undefined;
    if (isDeferredOutcome(outcome) || outcome.limited) {
      continue;
    }
    insertEvent(db, {
      actorType: 'daemon',
      runId: outcome.runId,
      factoryId: request.factory_id,
      goalId: request.goal_id,
      kind: 'master_triage',
      message: `request ${request.id}: ${decision?.action ?? 'no_decision'}`,
    });
    if (decision?.action === 'retry') {
      db.prepare(
        `UPDATE human_requests SET status = 'answered', answer = ?, answered_at = datetime('now') WHERE id = ? AND status = 'open'`,
      ).run(`마스터 판단으로 재시도: ${decision.instruction ?? ''}`, request.id);
      const goal = getGoal(db, request.goal_id);
      if (goal && goal.status === 'waiting_human') {
        setGoalStatus(db, goal, 'answer', { resumeTo: deriveRetryTarget(db, goal, {}) });
      }
    } else if (decision?.action === 'ask_human' && decision.question) {
      db.prepare(`UPDATE human_requests SET prompt = ? WHERE id = ?`).run(
        `${request.prompt}\n\n마스터 질문: ${decision.question}`,
        request.id,
      );
    }
  }
  await runGoals(db, deps, summary);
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
  loopOptions: DaemonLoopOptions = {},
): Promise<void> {
  const dbPath = resolveDbPath(options);
  const env = ensureUserEnv(process.env);
  const db = openDatabase(dbPath);
  let shutdown = false;
  const onSignal = (): void => {
    shutdown = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const check = checkSchemaVersion(db);
    if (!check.ok) {
      throw new Error(
        `schema version mismatch: db=${check.version}, expected=${LATEST_SCHEMA_VERSION}. ` +
          `Refusing to start. Apply migrations with the web process first.`,
      );
    }
    const knownSecrets = collectDaemonKnownSecrets(env);
    const deps = loopDeps ?? buildProductionLoopDeps(db, env);
    if (!deps) {
      console.log(
        `factory-daemon ready: db=${dbPath} schema=${check.version} ` +
          `sdk=${CURRENT_SDK_VERSION} user=${env['USER']} loop=${LOOP_NOT_CONFIGURED}`,
      );
      return;
    }
    const pollMs = resolvePollMs(db, env, loopOptions.pollMs);
    const maxLoops = loopOptions.maxLoops;
    let loops = 0;
    while (!shutdown && (maxLoops === undefined || loops < maxLoops)) {
      const seenEvent = latestEventId(db);
      const summary = await runLoop(db, { ...deps, knownSecrets });
      loops += 1;
      console.log(
        `factory-daemon loop done: db=${dbPath} schema=${check.version} ` +
          `sdk=${CURRENT_SDK_VERSION} user=${env['USER']} loops=${loops} summary=${JSON.stringify(summary)}`,
      );
      if (maxLoops !== undefined && loops >= maxLoops) break;
      if (shutdown) break;
      await sleepInterruptible(pollMs, () => shutdown || ownerActedSince(db, seenEvent));
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    db.close();
  }
}

export interface DaemonLoopOptions {
  pollMs?: number;
  maxLoops?: number;
}

export function resolvePollMs(
  db: DatabaseSync,
  env: Record<string, string | undefined> = process.env,
  overrideMs?: number,
): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) return overrideMs;
  const raw = getSetting(db, DAEMON_POLL_MS_KEY);
  if (raw !== null) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const fromEnv = Number(env['FACTORY_DAEMON_POLL_MS'] ?? '');
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_DAEMON_POLL_MS;
}

function latestEventId(db: DatabaseSync): number {
  return (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM events`).get() as { id: number }).id;
}

export function ownerActedSince(db: DatabaseSync, eventId: number): boolean {
  return db.prepare(`SELECT 1 FROM events WHERE id > ? AND actor_type = 'human' LIMIT 1`).get(eventId) !== undefined;
}

function sleepInterruptible(ms: number, shouldWake: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = (): void => {
      if (shouldWake() || Date.now() - started >= ms) resolve();
      else setTimeout(tick, Math.min(1000, ms));
    };
    setTimeout(tick, Math.min(1000, ms));
  });
}

if (process.argv[1]?.endsWith('main.ts')) {
  if (process.argv.includes('--migrate')) {
    const db = openDatabase(resolveDbPath({}));
    try {
      const version = applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
      console.log(`migrations applied: schema=${version}`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    } finally {
      db.close();
    }
  } else {
    startDaemon().catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
  }
}
export {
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
  defaultExecuteGit,
  scrubbedVerifyEnv,
  runVerifyCommand,
  defaultVerify,
  buildSessionPrompt,
  insertEvent,
  getGoal,
  setGoalStatus,
  dispatchQueuedGoals,
  deriveRetryTarget,
  applyPendingControls,
  applyPendingFactoryControls,
  extractToolCalls,
  spentTodayUsd,
  approvePlan,
  rejectPlan,
} from './core.ts';
export type { GoalRow, ToolCall } from './core.ts';
export { runSession } from './runsession.ts';
export type { RunSessionInput, RunSessionOutcome } from './runsession.ts';
export { runGoalStep, runTaskStage, buildPrPayload } from './stages.ts';
export type { TaskStageResult } from './stages.ts';
export { resumeInterrupted, probeLimitedGoals, drainBlocks, checkMergeReadyGoals } from './loopops.ts';
export type { LoopDeps } from './sessions.ts';
