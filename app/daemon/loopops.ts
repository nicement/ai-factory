import path from 'node:path';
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
import type { GoalRow } from './core.ts';
import { branchName, worktreePath, buildFetchCommand, buildWorktreeAddCommand, buildPushCommand, buildPrCreateCommand, buildWorktreeRemoveCommand } from './git.ts';
import { detectLimitSignal, canStartRun, canAutoResume, probeDelayMs, MAX_AUTO_RESUME_PROBES } from './limits.ts';
import { storeRunMessage, markRunHot, mergeToolResultFile } from './run_messages.ts';
import { followOpenPr } from './prfollow.ts';
import { parsePrView, defaultViewPr, prTargetFromArtifactRef } from './merge.ts';
import {
  recordAssumption,
  resolveBlock,
  judgeAssumptions,
  shouldRunBlockBatch,
} from './questions.ts';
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
import { runSession, isDeferredOutcome } from './runsession.ts';
import type { RunSessionInput, RunSessionOutcome } from './runsession.ts';

export async function resumeInterrupted(
  db: DatabaseSync,
  deps: LoopDeps,
): Promise<{ resumed: number; goals: number[] }> {
  const orphans = db
    .prepare(
      `SELECT r.id AS run_id, r.session_id, r.goal_id, r.task_id, r.factory_id
         FROM runs r JOIN goals g ON g.id = r.goal_id
        WHERE r.ended_at IS NULL
          AND (r.session_id IS NULL OR g.status NOT IN ('planning', 'running', 'reviewing', 'fixing'))
        ORDER BY r.id ASC`,
    )
    .all() as Array<{
    run_id: number;
    session_id: string | null;
    goal_id: number;
    task_id: number | null;
    factory_id: string;
  }>;
  for (const orphan of orphans) {
    finishRun(db, orphan.run_id, {
      sessionId: orphan.session_id,
      claudeAccountId: null,
      accountVerified: false,
      cost: computeRunCost(null, null),
      result: null,
    });
    markRunHot(db, orphan.run_id);
    insertEvent(db, {
      actorType: 'daemon',
      runId: orphan.run_id,
      factoryId: orphan.factory_id,
      goalId: orphan.goal_id,
      taskId: orphan.task_id,
      kind: 'restart',
      message: 'interrupted run without a resumable session closed',
    });
  }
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

const LIMITED_FROM: readonly GoalStatus[] = ['planning', 'plan_review', 'running', 'reviewing', 'fixing'];

export function limitResumeTarget(db: DatabaseSync, goal: GoalRow): GoalStatus {
  const row = db
    .prepare(
      `SELECT message FROM events WHERE goal_id = ? AND kind = 'state' AND message LIKE '% -> limited (limit)'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(goal.id) as { message: string } | undefined;
  const from = row?.message.split(' -> ')[0];
  return LIMITED_FROM.find((status) => status === from) ?? 'queued';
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
    if (!account) continue;
    if (account.limit_status === 'limited') {
      if (probeDelayMs(account.limited_until, nowMs) > 0) continue;
      const probes = db
        .prepare(
          `SELECT COUNT(*) AS c FROM events
            WHERE kind = 'limit_probe' AND claude_account_id = ? AND date(ts, 'localtime') = date('now', 'localtime')`,
        )
        .get(account.id) as { c: number };
      if (!canAutoResume(probes.c)) continue;
      probed += 1;
      insertEvent(db, {
        actorType: 'daemon',
        claudeAccountId: account.id,
        factoryId: goal.factory_id,
        goalId: goal.id,
        kind: 'limit_probe',
        message: `limit probe ${probes.c + 1} of ${MAX_AUTO_RESUME_PROBES}`,
      });
      const outcome = await runSession(db, deps, {
        goalId: goal.id,
        taskId: null,
        role: 'verify',
        factoryId: goal.factory_id ?? '',
        trigger: 'start',
        prompt: 'limit probe: reply with ok',
        skipGoalBudget: true,
      });
      if (outcome.limited || !outcome.accountOk || isDeferredOutcome(outcome)) continue;
      db.prepare(
        `UPDATE claude_accounts SET limit_status = 'ok', limited_until = NULL, rate_limit_type = NULL WHERE id = ?`,
      ).run(account.id);
    }
    const current = getGoal(db, goal.id);
    if (current) {
      const result = setGoalStatus(db, current, 'limit_recovered', { resumeTo: limitResumeTarget(db, current) });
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
    master: true,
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
    .prepare(
      `SELECT id, factory_id, repo_id, status FROM goals
        WHERE status = 'ready_to_merge'
           OR (status = 'waiting_human' AND EXISTS (SELECT 1 FROM artifacts a WHERE a.goal_id = goals.id AND a.kind = 'pr'))`,
    )
    .all() as Array<{ id: number; factory_id: string | null; repo_id: number; status: string }>;
  const viewPr = deps.viewPr ?? defaultViewPr;
  const executeGit = deps.executeGit ?? defaultExecuteGit;
  for (const goal of goals) {
    summary.checked += 1;
    const artifact = db
      .prepare(
        `SELECT ref FROM artifacts WHERE goal_id = ? AND kind = 'pr' ORDER BY id DESC LIMIT 1`,
      )
      .get(goal.id) as { ref: string } | undefined;
    const branch = artifact ? (prTargetFromArtifactRef(artifact.ref) ?? '') : '';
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
    const prRepo = db
      .prepare(`SELECT name FROM repos WHERE id = ?`)
      .get(goal.repo_id) as { name: string } | undefined;
    let view;
    let viewText = '';
    try {
      viewText = await viewPr(branch, prRepo?.name);
      view = parsePrView(viewText);
    } catch {
      summary.unknown += 1;
      continue;
    }
    const full = getGoal(db, goal.id);
    if (!full) {
      summary.unknown += 1;
      continue;
    }
    if (goal.status === 'waiting_human' && view.state !== 'merged') continue;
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
      const repoRow = db
        .prepare(`SELECT local_path FROM repos WHERE id = ?`)
        .get(goal.repo_id) as { local_path: string | null } | undefined;
      for (const task of tasks) {
        try {
          executeGit(buildWorktreeRemoveCommand(repoRow?.local_path ?? deps.repoRoot, path.join(deps.workRoot, task.worktree_path)));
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
        master: true,
        prompt: `회고: 목표 ${goal.id}가 merge됐다. 히스토리와 피드백에서 반복 패턴을 찾아 교훈 0~3건을 propose_knowledge로 남긴다. 놓친 버그가 있으면 규칙 후보로 남긴다`,
      });
    } else if (view.state === 'closed') {
      const result = setGoalStatus(db, full, 'closed_without_merge', {
        reason: [
          `PR ${branch}가 merge 없이 닫혔다.`,
          '결정할 것: GitHub에서 PR을 다시 열지, 목표를 취소할지입니다.',
          'PR을 다시 연 뒤에 다시 시작하면 리뷰부터 재검토합니다. 닫힌 채로 다시 시작하면 같은 카드가 돌아옵니다.',
        ].join('\n'),
      });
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
      summary.closed += 1;
    } else if (view.state === 'open') {
      summary.open += 1;
      if (full.status === 'ready_to_merge') await followOpenPr(db, deps, goal.id, viewText);
    } else {
      summary.unknown += 1;
    }
  }
  return summary;
}
