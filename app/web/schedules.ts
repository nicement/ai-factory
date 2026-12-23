import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../shared/db.ts';
import { SCHEDULE_REPEATS, nextRunAt, sqlTime, startScheduledGoal } from '../daemon/schedules.ts';
import type { ScheduleRepeat, ScheduleRow } from '../daemon/schedules.ts';
import { deriveGoalTitle } from './goals.ts';
import { ok, fail, asRecord, reqString, optInt, optNumber, humanEvent } from './helpers.ts';
import type { ApiResult } from './helpers.ts';

export const SCHEDULES_MAX = 50;

export function listSchedules(db: DatabaseSync): ApiResult {
  const schedules = db
    .prepare(
      `SELECT s.id, s.title, s.body, s.repo_id, r.name AS repo_name, s.repeat, s.day, s.time, s.enabled, s.next_run_at, s.last_run_at,
              s.last_goal_id, s.last_result, s.budget_usd, s.priority, g.status AS last_goal_status
         FROM goal_schedules s JOIN repos r ON r.id = s.repo_id LEFT JOIN goals g ON g.id = s.last_goal_id
        ORDER BY s.enabled DESC, s.next_run_at`,
    )
    .all();
  return ok({ schedules, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}

export function createSchedule(db: DatabaseSync, body: unknown, operatorId: number, now = new Date()): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const text = reqString(record, 'body');
  if (!text) return fail(400, 'body is required');
  const title = reqString(record, 'title') ?? deriveGoalTitle(text);
  const repoId = optInt(record, 'repo_id');
  const repeat = reqString(record, 'repeat') as ScheduleRepeat | null;
  const time = reqString(record, 'time') ?? '';
  const day = optInt(record, 'day') ?? 1;
  if (!title) return fail(400, 'title is required');
  if (repoId === null || !db.prepare(`SELECT id FROM repos WHERE id = ?`).get(repoId)) return fail(400, 'repo not found');
  if (!repeat || !SCHEDULE_REPEATS.includes(repeat)) return fail(400, 'invalid repeat');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return fail(400, 'time must be HH:MM');
  if (repeat === 'weekly' && (day < 0 || day > 6)) return fail(400, 'day must be 0-6');
  if (repeat === 'monthly' && (day < 1 || day > 31)) return fail(400, 'day must be 1-31');
  const { count } = db.prepare(`SELECT COUNT(*) AS count FROM goal_schedules`).get() as { count: number };
  if (count >= SCHEDULES_MAX) return fail(400, `up to ${SCHEDULES_MAX} schedules`);
  const next = sqlTime(nextRunAt({ repeat, day, time }, now));
  const row = db
    .prepare(
      `INSERT INTO goal_schedules (title, body, repo_id, priority, budget_usd, repeat, day, time, next_run_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(title, text, repoId, optInt(record, 'priority') ?? 0, optNumber(record, 'budget_usd'), repeat, day, time, next, operatorId);
  const id = Number(row.lastInsertRowid);
  humanEvent(db, operatorId, { goalId: null, kind: 'schedule_create', message: `schedule ${id} created: ${title}` });
  return ok({ schedule_id: id, title, next_run_at: next }, 201);
}

function getSchedule(db: DatabaseSync, id: number): ScheduleRow | undefined {
  return db
    .prepare(
      `SELECT id, title, body, repo_id, priority, budget_usd, repeat, day, time, last_goal_id, created_by FROM goal_schedules WHERE id = ?`,
    )
    .get(id) as unknown as ScheduleRow | undefined;
}

export function patchSchedule(db: DatabaseSync, id: number, body: unknown, operatorId: number, now = new Date()): ApiResult {
  const enabled = asRecord(body)?.['enabled'];
  if (typeof enabled !== 'boolean') return fail(400, 'enabled is required');
  const schedule = getSchedule(db, id);
  if (!schedule) return fail(404, 'schedule not found');
  db.prepare(`UPDATE goal_schedules SET enabled = ?, next_run_at = ? WHERE id = ?`).run(enabled ? 1 : 0, sqlTime(nextRunAt(schedule, now)), id);
  humanEvent(db, operatorId, { goalId: null, kind: 'schedule_update', message: `schedule ${id} ${enabled ? 'on' : 'off'}` });
  return ok({ schedule_id: id, enabled });
}

export function deleteSchedule(db: DatabaseSync, id: number, operatorId: number): ApiResult {
  if (!getSchedule(db, id)) return fail(404, 'schedule not found');
  db.prepare(`DELETE FROM goal_schedules WHERE id = ?`).run(id);
  humanEvent(db, operatorId, { goalId: null, kind: 'schedule_delete', message: `schedule ${id} deleted` });
  return ok({ schedule_id: id });
}

export function runSchedule(db: DatabaseSync, id: number, operatorId: number): ApiResult {
  const schedule = getSchedule(db, id);
  if (!schedule) return fail(404, 'schedule not found');
  const goalId = withTransaction(db, () => startScheduledGoal(db, schedule));
  if (goalId === null) return fail(400, '지난번에 맡긴 목표가 아직 끝나지 않았습니다.');
  humanEvent(db, operatorId, { goalId, kind: 'goal_register', message: `goal ${goalId} registered from schedule ${id}` });
  return ok({ goal_id: goalId }, 201);
}
