export interface LimitSignal {
  limited: boolean;

  resetsAtIso: string | null;
  rateLimitType: string | null;
}

export function resetsAtToIso(unixSeconds: number | null | undefined): string | null {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return null;
  return new Date(unixSeconds * 1000).toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function detectLimitSignal(message: unknown): LimitSignal {
  const none: LimitSignal = { limited: false, resetsAtIso: null, rateLimitType: null };
  if (!isRecord(message)) return none;

  if (message['type'] === 'rate_limit_event') {
    const info = message['rate_limit_info'];
    if (isRecord(info) && info['status'] === 'rejected') {
      return {
        limited: true,
        resetsAtIso: resetsAtToIso(info['resetsAt'] as number | undefined),
        rateLimitType: typeof info['rateLimitType'] === 'string' ? info['rateLimitType'] : null,
      };
    }
    return none;
  }
  if (message['type'] === 'assistant' && message['error'] === 'rate_limit') {
    return { limited: true, resetsAtIso: null, rateLimitType: null };
  }
  if (message['type'] === 'result') {
    const reason = message['terminal_reason'];
    if (reason === 'blocking_limit' || reason === 'rapid_refill_breaker') {
      return { limited: true, resetsAtIso: null, rateLimitType: null };
    }
  }
  return none;
}

export function canStartRun(spentTodayUsd: number, dailyBudgetUsd: number | null): boolean {
  if (dailyBudgetUsd === null || dailyBudgetUsd === undefined) return true;
  return spentTodayUsd < dailyBudgetUsd;
}

export const MAX_AUTO_RESUME_PROBES = 3;

export function canAutoResume(probeCount: number): boolean {
  return probeCount < MAX_AUTO_RESUME_PROBES;
}

export function probeDelayMs(resetsAtIso: string | null, nowMs: number = Date.now()): number {
  const defaultDelayMs = 30 * 60 * 1000;
  if (!resetsAtIso) return defaultDelayMs;
  const target = Date.parse(resetsAtIso);
  if (!Number.isFinite(target)) return defaultDelayMs;
  return Math.max(0, target - nowMs);
}
