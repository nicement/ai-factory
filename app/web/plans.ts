import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL } from '../shared/db.ts';
import {
  getGoal,
  setGoalStatus,
  deriveRetryTarget,
  insertEvent,
  approvePlan,
  rejectPlan,
} from '../daemon/main.ts';
import { validatePlanSubmission } from '../daemon/tools.ts';
import type { PlanSubmissionDraft } from '../daemon/tools.ts';
import type { ApiResult } from './helpers.ts';
import { ok, fail, asRecord, reqString, humanEvent } from './helpers.ts';
import { knowledgeAction } from './catalog.ts';

export function getPlan(db: DatabaseSync, planId: number): ApiResult {
  const plan = db
    .prepare(
      `SELECT p.id, p.goal_id, p.version, p.summary, p.body, p.run_id, p.status,
              p.decided_by, p.decided_note, p.created_at, p.decided_at,
              g.title AS goal_title, g.body AS goal_body, g.status AS goal_status
         FROM plans p JOIN goals g ON g.id = p.goal_id WHERE p.id = ?`,
    )
    .get(planId) as Record<string, unknown> | undefined;
  if (!plan) return fail(404, 'plan not found');
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(plan['body'] as string);
  } catch {
    parsed = null;
  }
  const tasks = db
    .prepare(`SELECT id, key, kind, title, status FROM tasks WHERE plan_id = ? ORDER BY id`)
    .all(planId);
  const validation =
    plan['status'] === 'proposed'
      ? validatePlanSubmission(
          parsed as PlanSubmissionDraft,
          `${String(plan['goal_title'] ?? '')}\n${String(plan['goal_body'] ?? '')}`,
        )
      : [];
  return ok({ plan: { ...plan, parsed }, tasks, validation });
}

export function listRequests(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const status = query['status'] ?? 'open';
  const rows = db
    .prepare(
      `SELECT hr.id, hr.goal_id, hr.kind, hr.prompt, hr.options, hr.plan_id, hr.block_id,
              hr.status, hr.answer, hr.answered_by, hr.created_at, hr.answered_at,
              g.title AS goal_title
         FROM human_requests hr LEFT JOIN goals g ON g.id = hr.goal_id
        WHERE hr.status = ? ORDER BY hr.created_at ASC`,
    )
    .all(status);
  return ok({ requests: rows });
}

export function answerRequest(
  db: DatabaseSync,
  requestId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const answer = reqString(record, 'answer');
  if (!answer) return fail(400, 'answer is required');
  const row = db
    .prepare(`SELECT id, goal_id, kind, status FROM human_requests WHERE id = ?`)
    .get(requestId) as
    | { id: number; goal_id: number; kind: string; status: string }
    | undefined;
  if (!row) return fail(404, 'request not found');
  if (row.status !== 'open') return fail(400, 'request already answered');
  if (row.kind === 'plan_approval') {
    return fail(400, 'plan_approval needs plan approve or reject');
  }
  db.prepare(
    `UPDATE human_requests SET status = 'answered', answer = ?, answered_by = ?, answered_at = datetime('now') WHERE id = ? AND status = 'open'`,
  ).run(answer, operatorId, requestId);
  if (row.kind === 'merge_ready') {
    const goal = getGoal(db, row.goal_id);
    if (goal && goal.status === 'ready_to_merge') {
      setGoalStatus(db, goal, 'merged');
    }
  }
  if (row.kind === 'question') {
    const goal = getGoal(db, row.goal_id);
    if (goal && goal.status === 'waiting_human') {
      db.prepare(`UPDATE goals SET fix_rounds = 0 WHERE id = ?`).run(row.goal_id);
      db.prepare(`UPDATE pr_checks SET fix_rounds = 0 WHERE goal_id = ?`).run(row.goal_id);
      setGoalStatus(db, goal, 'answer', { resumeTo: deriveRetryTarget(db, goal, {}) });
    }
  }
  humanEvent(db, operatorId, {
    goalId: row.goal_id,
    kind: 'request_answer',
    message: `request ${requestId} answered: ${answer}`,
  });
  return ok({ request_id: requestId });
}

export function approvePlanRoute(
  db: DatabaseSync,
  planId: number,
  operatorId: number,
): ApiResult {
  const result = approvePlan(db, planId, operatorId);
  if (!result.ok) return fail(400, result.reason ?? 'approve failed');
  return ok({ plan_id: planId, status: 'approved' });
}

export function rejectPlanRoute(
  db: DatabaseSync,
  planId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  const note = record ? reqString(record, 'note') : null;
  const result = rejectPlan(db, planId, operatorId, note);
  if (!result.ok) return fail(400, result.reason ?? 'reject failed');
  return ok({ plan_id: planId, status: 'rejected' });
}

export function resolveBlock(
  db: DatabaseSync,
  blockId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const answer = reqString(record, 'answer');
  if (!answer) return fail(400, 'answer is required');
  const row = db
    .prepare(`SELECT id, goal_id, status FROM blocks WHERE id = ?`)
    .get(blockId) as { id: number; goal_id: number; status: string } | undefined;
  if (!row) return fail(404, 'block not found');
  if (row.status !== 'open') return fail(400, 'block already resolved');
  db.prepare(
    `UPDATE blocks SET status = 'resolved', resolved_by = 'human', resolved_at = datetime('now') WHERE id = ?`,
  ).run(blockId);
  humanEvent(db, operatorId, {
    goalId: row.goal_id,
    kind: 'block_resolve',
    message: `block ${blockId} resolved: ${answer}`,
  });
  return ok({ block_id: blockId });
}

export function patchPlan(
  db: DatabaseSync,
  planId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const plan = db
    .prepare(
      `SELECT p.id, p.goal_id, p.body, p.status, g.title AS goal_title, g.body AS goal_body
         FROM plans p JOIN goals g ON g.id = p.goal_id WHERE p.id = ?`,
    )
    .get(planId) as
    | {
        id: number;
        goal_id: number;
        body: string;
        status: string;
        goal_title: string;
        goal_body: string;
      }
    | undefined;
  if (!plan) return fail(404, 'plan not found');
  if (plan.status !== 'proposed') return fail(400, 'only a proposed plan can be edited');
  const parsed = parseJson<PlanSubmissionDraft>(plan.body);
  if (!parsed.ok) return fail(400, `plan body is not valid JSON: ${parsed.error}`);
  const draft = parsed.value;
  const summary = reqString(record, 'summary');
  if (summary !== null) draft.summary = summary;
  const taskEdits = record['tasks'];
  if (taskEdits !== undefined) {
    if (!Array.isArray(taskEdits)) return fail(400, 'tasks must be an array');
    for (const edit of taskEdits as Array<Record<string, unknown>>) {
      const key = typeof edit['key'] === 'string' ? (edit['key'] as string) : null;
      if (!key) return fail(400, 'task edit needs a key');
      const task = (draft.tasks ?? []).find((t) => t.key === key);
      if (!task) return fail(400, `task not found: ${key}`);
      if (typeof edit['title'] === 'string' && (edit['title'] as string).trim()) {
        task.title = (edit['title'] as string).trim();
      }
      const contract = asRecord(edit['contract']);
      if (contract) {
        task.contract = { ...(task.contract ?? {}), ...contract };
      }
    }
  }
  const decisionEdits = record['decisions'];
  if (decisionEdits !== undefined) {
    if (!Array.isArray(decisionEdits)) return fail(400, 'decisions must be an array');
    for (const edit of decisionEdits as Array<Record<string, unknown>>) {
      const topic = typeof edit['topic'] === 'string' ? (edit['topic'] as string) : null;
      if (!topic) return fail(400, 'decision edit needs a topic');
      const decision = (draft.decisions ?? []).find((d) => d.topic === topic);
      if (!decision) return fail(400, `decision not found: ${topic}`);
      if (typeof edit['choice'] === 'string' && (edit['choice'] as string).trim()) {
        decision.choice = (edit['choice'] as string).trim();
      }
      if (typeof edit['rationale'] === 'string') {
        decision.rationale = edit['rationale'] as string;
      }
    }
  }
  const errors = validatePlanSubmission(draft, `${plan.goal_title}\n${plan.goal_body}`);
  if (errors.length) return fail(400, errors.join('; '));
  withTransaction(db, () => {
    db.prepare(`UPDATE plans SET body = ? WHERE id = ?`).run(JSON.stringify(draft), planId);
    humanEvent(db, operatorId, {
      goalId: plan.goal_id,
      kind: 'plan_edit',
      message: `plan ${planId} edited before approval`,
    });
  });
  return ok({ plan_id: planId, validation: [] });
}

export function overrideDecision(
  db: DatabaseSync,
  decisionId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const verdict = reqString(record, 'verdict');
  if (verdict !== 'accepted' && verdict !== 'rejected') {
    return fail(400, 'verdict must be accepted or rejected');
  }
  const note = reqString(record, 'note');
  const row = db
    .prepare(`SELECT id, goal_id, topic, source, status FROM decisions WHERE id = ?`)
    .get(decisionId) as
    | { id: number; goal_id: number; topic: string; source: string; status: string }
    | undefined;
  if (!row) return fail(404, 'decision not found');
  if (row.source !== 'assumption' || row.status !== 'pending_review') {
    return fail(400, 'only a pending_review assumption can be overridden');
  }
  const status = verdict === 'accepted' ? 'active' : 'rejected';
  db.prepare(
    `UPDATE decisions SET status = ?, reviewed_at = datetime('now'), review_note = ?, operator_id = ?
      WHERE id = ?`,
  ).run(status, note, operatorId, decisionId);
  if (verdict === 'rejected') {
    const source = db
      .prepare(
        `SELECT contract FROM tasks WHERE goal_id = ? AND kind = 'implement' ORDER BY id LIMIT 1`,
      )
      .get(row.goal_id) as { contract: string } | undefined;
    const key = `fix-${decisionId}`;
    db.prepare(
      `INSERT INTO tasks (goal_id, plan_id, key, kind, title, contract, depends_on, status)
       VALUES (?, COALESCE((SELECT MAX(plan_id) FROM tasks WHERE goal_id = ?), (SELECT MAX(id) FROM plans WHERE goal_id = ?)), ?, 'fix', ?, ?, '[]', 'todo')`,
    ).run(row.goal_id, row.goal_id, row.goal_id, key, `Fix assumption ${decisionId}`, source?.contract ?? '{}');
  }
  humanEvent(db, operatorId, {
    goalId: row.goal_id,
    kind: 'decision_override',
    message: `assumption ${decisionId} (${row.topic}) ${verdict}`,
  });
  return ok({ decision_id: decisionId, status });
}

export function batchInbox(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const items = record['items'];
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return fail(400, 'items must be an array of 1 to 50 entries');
  }
  const results: Array<{ source: string; id: number; ok: boolean; error?: string }> = [];
  for (const raw of items as Array<Record<string, unknown>>) {
    const source = typeof raw['source'] === 'string' ? (raw['source'] as string) : '';
    const id = typeof raw['id'] === 'number' ? (raw['id'] as number) : -1;
    const action = typeof raw['action'] === 'string' ? (raw['action'] as string) : '';
    let result: ApiResult;
    if (source === 'request' && action === 'answer') {
      result = withTransaction(db, () => answerRequest(db, id, { answer: raw['answer'] }, operatorId));
    } else if (source === 'block' && action === 'resolve') {
      result = withTransaction(db, () => resolveBlock(db, id, { answer: raw['answer'] }, operatorId));
    } else if (source === 'knowledge' && (action === 'approve' || action === 'retire')) {
      result = withTransaction(db, () => knowledgeAction(db, id, action, operatorId));
    } else {
      results.push({ source, id, ok: false, error: 'unknown batch action' });
      continue;
    }
    const bodyRecord = asRecord(result.body);
    results.push({
      source,
      id,
      ok: result.status < 400,
      error: result.status < 400 ? undefined : String(bodyRecord?.['error'] ?? 'failed'),
    });
  }
  return ok({ results });
}
