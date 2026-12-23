import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../shared/db.ts';
import { getGoal, insertEvent, setGoalStatus } from './core.ts';

export const SCHEDULE_REPEATS = ['daily', 'weekdays', 'weekly', 'monthly'] as const;
export type ScheduleRepeat = (typeof SCHEDULE_REPEATS)[number];

export interface ScheduleTiming {
  repeat: ScheduleRepeat;
  day: number;
  time: string;
}

export interface ScheduleRow extends ScheduleTiming {
  id: number;
  title: string;
  body: string;
  repo_id: number;
  priority: number;
  budget_usd: number | null;
  last_goal_id: number | null;
  created_by: number;
}

export function nextRunAt(timing: ScheduleTiming, from: Date): Date {
  const [hour, minute] = timing.time.split(':').map(Number) as [number, number];
  if (timing.repeat === 'monthly') {
    for (let offset = 0; ; offset += 1) {
      const lastDay = new Date(from.getFullYear(), from.getMonth() + offset + 1, 0).getDate();
      const candidate = new Date(from.getFullYear(), from.getMonth() + offset, Math.min(timing.day, lastDay), hour, minute);
      if (candidate > from) return candidate;
    }
  }
  for (let offset = 0; ; offset += 1) {
    const candidate = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset, hour, minute);
    if (candidate <= from) continue;
    const weekday = candidate.getDay();
    if (timing.repeat === 'weekdays' && (weekday === 0 || weekday === 6)) continue;
    if (timing.repeat === 'weekly' && weekday !== timing.day) continue;
    return candidate;
  }
}

export function sqlTime(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function startScheduledGoal(db: DatabaseSync, schedule: ScheduleRow, now = new Date()): number | null {
  const previous = schedule.last_goal_id === null ? null : getGoal(db, schedule.last_goal_id);
  if (previous && !['done', 'cancelled', 'failed'].includes(previous.status)) return null;
  const title = `${schedule.title} (${now.getMonth() + 1}/${now.getDate()})`;
  const row = db
    .prepare(
      `INSERT INTO goals (repo_id, title, body, priority, budget_usd, created_by, schedule_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(schedule.repo_id, title, schedule.body, schedule.priority, schedule.budget_usd, schedule.created_by, schedule.id);
  const goalId = Number(row.lastInsertRowid);
  const goal = getGoal(db, goalId);
  if (goal) setGoalStatus(db, goal, 'start');
  db.prepare(`UPDATE goal_schedules SET last_run_at = ?, last_goal_id = ?, last_result = 'started' WHERE id = ?`).run(
    sqlTime(now),
    goalId,
    schedule.id,
  );
  return goalId;
}

export function runDueSchedules(db: DatabaseSync, now = new Date()): number {
  const due = db
    .prepare(
      `SELECT s.id, s.title, s.body, s.repo_id, s.priority, s.budget_usd, s.repeat, s.day, s.time, s.last_goal_id, s.created_by
         FROM goal_schedules s JOIN repos r ON r.id = s.repo_id
        WHERE s.enabled = 1 AND r.enabled = 1 AND s.next_run_at <= ? ORDER BY s.id`,
    )
    .all(sqlTime(now)) as unknown as ScheduleRow[];
  let started = 0;
  for (const schedule of due) {
    withTransaction(db, () => {
      db.prepare(`UPDATE goal_schedules SET next_run_at = ? WHERE id = ?`).run(sqlTime(nextRunAt(schedule, now)), schedule.id);
      const goalId = startScheduledGoal(db, schedule, now);
      if (goalId === null) {
        db.prepare(`UPDATE goal_schedules SET last_result = 'skipped' WHERE id = ?`).run(schedule.id);
      } else {
        started += 1;
      }
      insertEvent(db, {
        actorType: 'daemon',
        goalId,
        kind: 'schedule',
        message: goalId === null
          ? `schedule ${schedule.id} skipped: goal ${schedule.last_goal_id} is not finished`
          : `schedule ${schedule.id} registered goal ${goalId}`,
      });
    });
  }
  return started;
}
