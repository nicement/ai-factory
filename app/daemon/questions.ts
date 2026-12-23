import type { DatabaseSync } from 'node:sqlite';
import { getSettingNumber, BLOCK_BATCH_MINUTES_KEY } from '../shared/settings.ts';
import { taskTransition } from './machine.ts';

export const DEFAULT_BLOCK_BATCH_MINUTES = 10;

export interface DecisionRow {
  id: number;
  goal_id: number;
  topic: string;
  choice: string;
  status: string;
  source: string;
}

export function lookupDecision(
  db: DatabaseSync,
  goalId: number,
  topic: string,
): DecisionRow | null {
  const row = db
    .prepare(
      `SELECT id, goal_id, topic, choice, status, source FROM decisions
        WHERE goal_id = ? AND topic = ? AND status = 'active'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(goalId, topic) as DecisionRow | undefined;
  return row ?? null;
}

export function matchesTopicPattern(pattern: string, topic: string): boolean {
  if (pattern.endsWith('*')) return topic.startsWith(pattern.slice(0, -1));
  return (
    topic === pattern || topic.startsWith(`${pattern}/`) || topic.startsWith(`${pattern}:`)
  );
}

export interface RuleRow {
  id: number;
  topic_pattern: string;
  answer: string;
  scope: string;
  repo_id: number | null;
}

export function findRule(
  db: DatabaseSync,
  topic: string,
  repoId: number | null,
): RuleRow | null {
  const rows = db
    .prepare(
      `SELECT id, topic_pattern, answer, scope, repo_id FROM rules
        WHERE enabled = 1 AND (scope = 'global' OR repo_id = ?)
        ORDER BY id ASC`,
    )
    .all(repoId) as unknown as RuleRow[];
  for (const row of rows) {
    if (matchesTopicPattern(row.topic_pattern, topic)) return row;
  }
  return null;
}

export function recordAssumption(
  db: DatabaseSync,
  input: {
    goalId: number;
    taskId: number | null;
    runId: number | null;
    topic: string;
    choice: string;
    rationale?: string | null;
  },
): number {
  const duplicate = db
    .prepare(
      `SELECT id FROM decisions WHERE goal_id = ? AND topic = ? AND status IN ('active', 'pending_review') LIMIT 1`,
    )
    .get(input.goalId, input.topic) as { id: number } | undefined;
  if (duplicate) return duplicate.id;
  const row = db
    .prepare(
      `INSERT INTO decisions (goal_id, task_id, topic, choice, rationale, source, status, reversible, run_id)
       VALUES (?, ?, ?, ?, ?, 'assumption', 'active', 1, ?)`,
    )
    .run(
      input.goalId,
      input.taskId,
      input.topic,
      input.choice,
      input.rationale ?? null,
      input.runId,
    );
  return Number(row.lastInsertRowid);
}

export interface BlockRow {
  id: number;
  task_id: number;
  goal_id: number;
  topic: string;
  detail: string;
  status: string;
  run_id: number;
}

export function resolveBlock(
  db: DatabaseSync,
  input: { blockId: number; goalId: number; runId: number | null },
): { resolution: 'rule' | 'cache' | 'batch'; decisionId?: number } {
  const block = db
    .prepare(
      `SELECT id, task_id, goal_id, topic, detail, status, run_id FROM blocks WHERE id = ?`,
    )
    .get(input.blockId) as BlockRow | undefined;
  if (!block || block.status !== 'open') return { resolution: 'batch' };
  const goal = db
    .prepare(`SELECT repo_id FROM goals WHERE id = ?`)
    .get(input.goalId) as { repo_id: number } | undefined;
  const rule = findRule(db, block.topic, goal?.repo_id ?? null);
  if (rule) {
    const decisionRow = db
      .prepare(
        `INSERT INTO decisions (goal_id, task_id, topic, choice, rationale, source, status, reversible, run_id, rule_id)
         VALUES (?, ?, ?, ?, ?, 'rule', 'active', 1, ?, ?)`,
      )
      .run(
        input.goalId,
        block.task_id,
        block.topic,
        rule.answer,
        null,
        input.runId,
        rule.id,
      );
    const decisionId = Number(decisionRow.lastInsertRowid);
    db.prepare(
      `UPDATE blocks SET status = 'resolved', resolved_by = 'rule', resolved_run_id = ?,
             decision_id = ?, resolved_at = datetime('now') WHERE id = ?`,
    ).run(input.runId, decisionId, input.blockId);
    unblockTask(db, block.task_id);
    return { resolution: 'rule', decisionId };
  }
  const cached = lookupDecision(db, input.goalId, block.topic);
  if (cached) {
    db.prepare(
      `UPDATE blocks SET status = 'resolved', resolved_by = 'cache', resolved_run_id = ?,
             decision_id = ?, resolved_at = datetime('now') WHERE id = ?`,
    ).run(input.runId, cached.id, input.blockId);
    unblockTask(db, block.task_id);
    return { resolution: 'cache', decisionId: cached.id };
  }
  return { resolution: 'batch' };
}

function unblockTask(db: DatabaseSync, taskId: number): void {
  const task = db
    .prepare(`SELECT status FROM tasks WHERE id = ?`)
    .get(taskId) as { status: string } | undefined;
  if (!task) return;
  const result = taskTransition(task.status as 'todo' | 'running' | 'blocked' | 'done' | 'failed' | 'cancelled', 'unblock');
  if (result.ok) {
    db.prepare(`UPDATE tasks SET status = ?, version = version + 1 WHERE id = ? AND status = ?`).run(
      result.to,
      taskId,
      task.status,
    );
  }
}

export interface OpenAssumption {
  id: number;
  topic: string;
  choice: string;
  rationale: string | null;
}

export function unreviewedAssumptions(db: DatabaseSync, goalId: number): OpenAssumption[] {
  return db
    .prepare(
      `SELECT id, topic, choice, rationale FROM decisions
        WHERE goal_id = ? AND source = 'assumption' AND status = 'active' AND reviewed_at IS NULL
        ORDER BY id ASC LIMIT 50`,
    )
    .all(goalId) as unknown as OpenAssumption[];
}

export function answerDecisionLookup(db: DatabaseSync, goalId: number, topic?: string): string {
  const goal = db.prepare(`SELECT repo_id FROM goals WHERE id = ?`).get(goalId) as { repo_id: number } | undefined;
  const repoId = goal?.repo_id ?? null;
  const decisions = db
    .prepare(
      `SELECT d.goal_id, d.topic, d.choice, d.rationale, d.source
         FROM decisions d JOIN goals g ON g.id = d.goal_id
        WHERE d.status = 'active' AND (d.goal_id = ? OR g.repo_id = ?)
        ORDER BY (d.goal_id = ?) DESC, d.id DESC LIMIT 300`,
    )
    .all(goalId, repoId, goalId) as Array<{
    goal_id: number;
    topic: string;
    choice: string;
    rationale: string | null;
    source: string;
  }>;
  const rules = db
    .prepare(
      `SELECT topic_pattern, answer FROM rules WHERE enabled = 1 AND (scope = 'global' OR repo_id = ?) ORDER BY id ASC`,
    )
    .all(repoId) as Array<{ topic_pattern: string; answer: string }>;
  const needle = topic?.trim().toLowerCase() ?? '';
  const contains = (...texts: Array<string | null>): boolean =>
    texts.some((text) => text?.toLowerCase().includes(needle));
  const matched = decisions.filter((d) => !needle || contains(d.topic, d.choice, d.rationale)).slice(0, 30);
  const matchedRules = rules
    .filter((r) => !needle || contains(r.topic_pattern, r.answer) || matchesTopicPattern(r.topic_pattern, topic?.trim() ?? ''))
    .slice(0, 30);
  if (matched.length === 0 && matchedRules.length === 0) {
    const topics = [...new Set(decisions.map((d) => d.topic))].slice(0, 30);
    return topics.length > 0
      ? `No decision matches "${topic?.trim() ?? ''}". Recorded topics: ${topics.join(', ')}`
      : 'No decisions are recorded for this goal or repository.';
  }
  return [
    ...matchedRules.map((r) => `- [owner rule] ${r.topic_pattern}: ${r.answer}`),
    ...matched.map(
      (d) =>
        `- [${d.goal_id === goalId ? 'this goal' : `goal ${d.goal_id}`}, ${d.source}] ${d.topic}: ${d.choice}${d.rationale ? ` (${d.rationale})` : ''}`,
    ),
  ].join('\n');
}

export interface AssumptionJudgment {
  decision_id?: number;
  verdict?: string;
  reason?: string;
}

export function judgeAssumptions(
  db: DatabaseSync,
  goalId: number,
  reviewRunId: number,
  judgments: AssumptionJudgment[],
  createFixTasks = true,
): { accepted: number; rejected: number; fixKeys: string[] } {
  let accepted = 0;
  let rejected = 0;
  const fixKeys: string[] = [];
  for (const judgment of judgments) {
    if (!judgment.decision_id) continue;
    if (judgment.verdict === 'accepted') {
      db.prepare(
        `UPDATE decisions SET status = 'active', reviewed_run_id = ?, reviewed_at = datetime('now'),
               review_note = ? WHERE id = ? AND goal_id = ?`,
      ).run(reviewRunId, judgment.reason ?? null, judgment.decision_id, goalId);
      accepted += 1;
    } else if (judgment.verdict === 'rejected') {
      db.prepare(
        `UPDATE decisions SET status = 'rejected', reviewed_run_id = ?, reviewed_at = datetime('now'),
               review_note = ? WHERE id = ? AND goal_id = ?`,
      ).run(reviewRunId, judgment.reason ?? null, judgment.decision_id, goalId);
      rejected += 1;
      if (!createFixTasks) continue;
      const source = db
        .prepare(
          `SELECT contract FROM tasks WHERE goal_id = ? AND kind = 'implement' ORDER BY id LIMIT 1`,
        )
        .get(goalId) as { contract: string } | undefined;
      const key = `fix-${judgment.decision_id}`;
      db.prepare(
        `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
         VALUES (?, (SELECT MAX(plan_id) FROM tasks WHERE goal_id = ?), ?, 'fix', ?, ?, '[]', 'todo')`,
      ).run(
        goalId,
        goalId,
        key,
        `Fix assumption ${judgment.decision_id}`,
        source?.contract ?? '{}',
      );
      fixKeys.push(key);
    }
  }
  return { accepted, rejected, fixKeys };
}

export function shouldRunBlockBatch(
  db: DatabaseSync,
  goalId: number,
  nowMs: number = Date.now(),
  opts: { reviewFinished?: boolean } = {},
): { due: boolean; reason?: string } {
  if (opts.reviewFinished) return { due: true, reason: 'review_finished' };
  const batchMinutes = getSettingNumber(db, BLOCK_BATCH_MINUTES_KEY, DEFAULT_BLOCK_BATCH_MINUTES);
  const oldest = db
    .prepare(
      `SELECT MIN(created_at) AS t FROM blocks WHERE goal_id = ? AND status = 'open'`,
    )
    .get(goalId) as { t: string | null };
  if (oldest.t) {
    const ageMs = nowMs - Date.parse(oldest.t.replace(' ', 'T') + 'Z');
    if (ageMs > batchMinutes * 60 * 1000) return { due: true, reason: 'oldest_block_overdue' };
  }
  const tasks = db
    .prepare(
      `SELECT id, key, depends_on, status FROM tasks WHERE goal_id = ? AND status IN ('todo', 'running', 'blocked')`,
    )
    .all(goalId) as Array<{ id: number; key: string; depends_on: string; status: string }>;
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  let runnable = 0;
  let blocked = 0;
  for (const task of tasks) {
    if (task.status === 'blocked') blocked += 1;
    if (task.status !== 'todo') continue;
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
    if (depsDone) runnable += 1;
  }
  if (blocked > 0 && runnable === 0) return { due: true, reason: 'no_runnable_tasks' };
  return { due: false };
}
