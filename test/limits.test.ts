import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLimitSignal,
  canStartRun,
  canAutoResume,
  probeDelayMs,
  MAX_AUTO_RESUME_PROBES,
} from '../app/daemon/limits.ts';

test('한도: rate_limit_event rejected면 limited, resetsAt을 ISO로 바꾼다', () => {
  const signal = detectLimitSignal({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt: 1796878800, rateLimitType: 'session' },
  });
  assert.equal(signal.limited, true);
  assert.equal(signal.resetsAtIso, new Date(1796878800 * 1000).toISOString());
  assert.equal(signal.rateLimitType, 'session');
});

test('한도: allowed면 limited가 아니다', () => {
  assert.equal(
    detectLimitSignal({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', resetsAt: 1796878800, utilization: 0.1 },
    }).limited,
    false,
  );
});

test('한도: assistant error rate_limit과 terminal_reason blocking_limit/rapid_refill_breaker', () => {
  assert.equal(detectLimitSignal({ type: 'assistant', error: 'rate_limit' }).limited, true);
  assert.equal(
    detectLimitSignal({ type: 'result', terminal_reason: 'blocking_limit' }).limited,
    true,
  );
  assert.equal(
    detectLimitSignal({ type: 'result', terminal_reason: 'rapid_refill_breaker' }).limited,
    true,
  );
  assert.equal(
    detectLimitSignal({ type: 'result', terminal_reason: 'completed' }).limited,
    false,
  );
});

test('한도: api_error 429만으로는 한도로 보지 않는다 (구독 기준이 아니다)', () => {
  assert.equal(
    detectLimitSignal({ type: 'result', terminal_reason: 'api_error', api_error_status: 429 })
      .limited,
    false,
  );
  assert.equal(
    detectLimitSignal({ type: 'assistant', error: 'Request rejected (429)' }).limited,
    false,
  );
});

test('하루 예산: 넘으면 새 run을 시작하지 않는다', () => {
  assert.equal(canStartRun(9.5, 10), true);
  assert.equal(canStartRun(10, 10), false);
  assert.equal(canStartRun(999, null), true);
});

test('자동 재개는 최대 3회', () => {
  assert.equal(MAX_AUTO_RESUME_PROBES, 3);
  assert.equal(canAutoResume(0), true);
  assert.equal(canAutoResume(2), true);
  assert.equal(canAutoResume(3), false);
});

test('프로브 대기: resetsAt이 없으면 30분, 있으면 그때까지', () => {
  assert.equal(probeDelayMs(null), 30 * 60 * 1000);
  assert.equal(probeDelayMs(new Date(1000).toISOString(), 0), 1000);
  assert.equal(probeDelayMs(new Date(0).toISOString(), 1000), 0);
});
