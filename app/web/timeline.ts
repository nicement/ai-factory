import type { DatabaseSync } from 'node:sqlite';
import { withRunLiveness } from '../shared/liveness.ts';
import { ok, fail, asRecord } from './helpers.ts';
import type { ApiResult } from './helpers.ts';

export const TIMELINE_STEP_ROWS = 60;
export const TIMELINE_MESSAGES = 200;
export const TIMELINE_RUNS = 50;
const STEP_TEXT_MAX = 1200;
const STEP_DETAIL_MAX = 160;

const TOOL_LABELS: Record<string, string> = {
  Read: '파일 읽기',
  Edit: '파일 고치기',
  MultiEdit: '파일 고치기',
  Write: '파일 쓰기',
  Bash: '명령 실행',
  Grep: '찾기',
  Glob: '찾기',
  WebSearch: '웹 검색',
  WebFetch: '웹 읽기',
  submit_plan: '계획 제출',
  submit_review: '리뷰 제출',
  lookup_decisions: '정해둔 답 찾기',
  resolve_blocks: '막힘 풀기',
  escalate_to_human: '사람에게 묻기',
  report_progress: '진행 보고',
  attach_artifact: '산출물 올리기',
  record_assumption: '가정 기록',
  propose_knowledge: '배운 점 기록',
  block: '막힘 보고',
  master_decision: '마스터 판단',
};

export interface TimelineStep {
  kind: 'text' | 'tool';
  text: string;
  detail?: string;
  failed?: boolean;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toolDetail(input: unknown): string {
  const record = asRecord(input);
  if (!record) return '';
  const file = record['file_path'] ?? record['path'];
  if (typeof file === 'string' && file) return clip(file.split('/').filter(Boolean).slice(-3).join('/'), STEP_DETAIL_MAX);
  for (const key of ['description', 'command', 'pattern', 'url', 'query', 'topic', 'title', 'summary', 'action']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return clip(value.trim().split('\n')[0] as string, STEP_DETAIL_MAX);
  }
  return '';
}

export function timelineSteps(rows: ReadonlyArray<{ type: string; body: string | null }>): TimelineStep[] {
  const steps: TimelineStep[] = [];
  const byTool = new Map<string, TimelineStep>();
  const addText = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) steps.push({ kind: 'text', text: clip(value.trim(), STEP_TEXT_MAX) });
  };
  const addTool = (name: unknown, input: unknown, id: unknown): void => {
    if (typeof name !== 'string' || !name) return;
    const short = name.replace(/^mcp__.+?__/, '');
    const step: TimelineStep = { kind: 'tool', text: TOOL_LABELS[short] ?? short, detail: toolDetail(input) };
    steps.push(step);
    if (typeof id === 'string') byTool.set(id, step);
  };
  for (const row of rows) {
    if (row.type !== 'assistant' && row.type !== 'user' && row.type !== 'tool_use') continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(row.body ?? 'null'));
    } catch {
      parsed = null;
    }
    if (!parsed) continue;
    if (row.type === 'tool_use') {
      addTool(parsed['tool_name'] ?? parsed['name'], parsed['input'], parsed['id']);
      continue;
    }
    const content = asRecord(parsed['message'])?.['content'];
    if (!Array.isArray(content)) {
      if (row.type === 'assistant') addText(parsed['text'] ?? content);
      continue;
    }
    for (const entry of content) {
      const block = asRecord(entry);
      if (!block) continue;
      if (row.type === 'user') {
        const step = typeof block['tool_use_id'] === 'string' ? byTool.get(block['tool_use_id']) : undefined;
        if (step && block['is_error'] === true) step.failed = true;
      } else if (block['type'] === 'text') addText(block['text']);
      else if (block['type'] === 'tool_use') addTool(block['name'], block['input'], block['id']);
    }
  }
  return steps;
}

export function getGoalTimeline(db: DatabaseSync, goalId: number, rev?: string): ApiResult {
  const goal = db.prepare(`SELECT status FROM goals WHERE id = ?`).get(goalId) as { status: string } | undefined;
  if (!goal) return fail(404, 'goal not found');
  const marks = db
    .prepare(
      `SELECT (SELECT COALESCE(MAX(id), 0) FROM goal_messages WHERE goal_id = :goal) AS messages,
              (SELECT COALESCE(MAX(id), 0) FROM goal_comments WHERE goal_id = :goal) AS comments,
              (SELECT COUNT(*) FROM goal_comments WHERE goal_id = :goal AND answered_at IS NOT NULL) AS answered,
              (SELECT COALESCE(MAX(id), 0) FROM runs WHERE goal_id = :goal) AS runs,
              (SELECT COUNT(*) FROM runs WHERE goal_id = :goal AND ended_at IS NOT NULL) AS ended,
              (SELECT COALESCE(SUM((SELECT COALESCE(MAX(m.seq), -1) + 1 FROM run_messages m WHERE m.run_id = r.id)), 0)
                 FROM runs r WHERE r.goal_id = :goal AND r.ended_at IS NULL) AS live`,
    )
    .get({ goal: goalId }) as Record<string, number>;
  const current = [goal.status, ...Object.values(marks)].join('.');
  if (rev === current) return ok({ rev: current, unchanged: true });
  const items: Array<Record<string, unknown> & { at: string; order: number }> = [];
  const messages = db
    .prepare(
      `SELECT id, author, kind, body, created_at FROM goal_messages WHERE goal_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(goalId, TIMELINE_MESSAGES) as Array<{ id: number; author: string; kind: string; body: string; created_at: string }>;
  for (const row of messages) {
    items.push({ type: 'message', id: row.id, author: row.author, kind: row.kind, body: row.kind === 'report' ? '' : row.body, at: row.created_at, order: 1 });
  }
  const comments = db
    .prepare(
      `SELECT id, author, body, answered_at, created_at FROM goal_comments WHERE goal_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(goalId, TIMELINE_MESSAGES) as Array<{ id: number; author: string; body: string; answered_at: string | null; created_at: string }>;
  for (const row of comments) {
    items.push({ type: 'comment', id: row.id, author: row.author, body: row.body, answered: row.answered_at !== null, at: row.created_at, order: 2 });
  }
  const runs = withRunLiveness(
    db
      .prepare(
        `SELECT id, role, model, provider, factory_id, started_at, ended_at, result_subtype, cost_usd,
                (SELECT MAX(m.ts) FROM run_messages m WHERE m.run_id = runs.id) AS last_at
           FROM runs WHERE goal_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(goalId, TIMELINE_RUNS) as Array<Record<string, unknown>>,
  );
  for (const run of runs) {
    const active = run['ended_at'] === null;
    const rows = active
      ? (db
          .prepare(`SELECT type, body FROM run_messages WHERE run_id = ? ORDER BY seq DESC LIMIT ?`)
          .all(run['id'] as number, TIMELINE_STEP_ROWS) as Array<{ type: string; body: string | null }>)
      : [];
    items.push({ ...run, type: 'run', active, steps: timelineSteps(rows.reverse()), at: run['started_at'] as string, order: 0 });
  }
  items.sort((a, b) => Number(a['active'] === true) - Number(b['active'] === true) || a.at.localeCompare(b.at) || a.order - b.order || (a['id'] as number) - (b['id'] as number));
  return ok({ rev: current, status: goal.status, items: items.map(({ order: _order, ...item }) => item) });
}
