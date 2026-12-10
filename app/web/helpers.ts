import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  getGoal,
  setGoalStatus,
  insertEvent,
  approvePlan,
  rejectPlan,
} from '../daemon/main.ts';

export const RUN_LIST_LIMIT = 200;

export function validDateParam(value: string | undefined): boolean {
  return value === undefined || !Number.isNaN(Date.parse(value));
}

export interface ApiResult {
  status: number;
  body: unknown;
}

export function ok(body: unknown, status = 200): ApiResult {
  return { status, body };
}

export function fail(status: number, message: string): ApiResult {
  return { status, body: { error: message } };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function reqString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim();
}

export function optNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

export function optInt(record: Record<string, unknown>, key: string): number | null {
  const value = optNumber(record, key);
  if (value === null) return null;
  return Math.trunc(value);
}

export function queryInt(
  query: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = query[key];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function humanEvent(
  db: DatabaseSync,
  operatorId: number,
  input: { goalId?: number | null; kind: string; message: string; data?: unknown },
): void {
  insertEvent(db, {
    actorType: 'human',
    operatorId,
    goalId: input.goalId ?? null,
    kind: input.kind,
    message: input.message,
    data: input.data,
  });
}

export function daysUntilExpiry(
  expiresAt: string | null | undefined,
  now = Date.now(),
): number | null {
  if (!expiresAt) return null;
  const text = expiresAt.includes('T') ? expiresAt : `${expiresAt.replace(' ', 'T')}Z`;
  const t = Date.parse(text);
  if (Number.isNaN(t)) return null;
  const startOfDay = (ms: number): number => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  return Math.round((startOfDay(t) - startOfDay(now)) / 86400000);
}
