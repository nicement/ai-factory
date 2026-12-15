export type RunLiveness = 'live' | 'stale' | 'unverifiable' | 'exited';

export const RUN_STALE_AFTER_SECONDS = 300;

function parseDbTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

export function classifyRunLiveness(
  run: { started_at?: string | null; last_at?: string | null; ended_at?: string | null },
  nowMs: number = Date.now(),
): { liveness: RunLiveness; evidence_at: string | null; evidence_age_seconds: number | null } {
  if (run.ended_at) {
    return { liveness: 'exited', evidence_at: run.ended_at, evidence_age_seconds: null };
  }
  const lastMs = parseDbTime(run.last_at);
  if (lastMs === null) {
    const startedMs = parseDbTime(run.started_at);
    return {
      liveness: 'unverifiable',
      evidence_at: null,
      evidence_age_seconds:
        startedMs === null ? null : Math.max(0, Math.floor((nowMs - startedMs) / 1000)),
    };
  }
  const ageSeconds = Math.max(0, Math.floor((nowMs - lastMs) / 1000));
  return {
    liveness: ageSeconds <= RUN_STALE_AFTER_SECONDS ? 'live' : 'stale',
    evidence_at: run.last_at ?? null,
    evidence_age_seconds: ageSeconds,
  };
}

export function withRunLiveness<T extends Record<string, unknown>>(
  rows: T[],
  nowMs: number = Date.now(),
): Array<T & ReturnType<typeof classifyRunLiveness>> {
  return rows.map((row) => ({
    ...row,
    ...classifyRunLiveness(
      row as { started_at?: string | null; last_at?: string | null; ended_at?: string | null },
      nowMs,
    ),
  }));
}
