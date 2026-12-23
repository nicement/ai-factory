import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeRunCost,
  drainQuery,
  checkRunAccount,
  insertRun,
  finishRun,
  prevSessionCumUsd,
} from '../app/daemon/sessions.ts';
import type { QueryHandle, ResultLike } from '../app/daemon/sessions.ts';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

test('비용: 첫 run은 누적값 그대로 (first)', () => {
  const cost = computeRunCost(
    { total_cost_usd: 0.05, modelUsage: { costUSD: 0.05, inputTokens: 100, outputTokens: 20 } },
    null,
  );
  assert.equal(cost.source, 'first');
  assert.equal(cost.costUsd, 0.05);
  assert.equal(cost.inputTokens, 100);
});

test('비용: resume run은 직전 누적과의 차 (delta)', () => {
  const cost = computeRunCost({ total_cost_usd: 0.08 }, 0.05);
  assert.equal(cost.source, 'delta');
  assert.equal(cost.costUsd, 0.03);
});

test('비용: model_usage_since_last_result가 있으면 그 값을 쓴다 (since_last)', () => {
  const cost = computeRunCost(
    {
      total_cost_usd: 0.08,
      model_usage_since_last_result: { costUSD: 0.02, inputTokens: 50, outputTokens: 10 },
    },
    0.05,
  );
  assert.equal(cost.source, 'since_last');
  assert.equal(cost.costUsd, 0.02);
  assert.equal(cost.inputTokens, 50);
});

test('비용: result가 없으면 unknown, cost null', () => {
  const cost = computeRunCost(null, 0.05);
  assert.equal(cost.source, 'unknown');
  assert.equal(cost.costUsd, null);
});

test('계정 대조: email 대소문자 무시 + org_name 일치해야 통과', () => {
  assert.equal(
    checkRunAccount(
      { email: 'HK@example.com', organization: 'Spodia' },
      { email: 'hk@example.com', orgName: 'Spodia' },
    ).ok,
    true,
  );
  assert.equal(
    checkRunAccount({ email: 'other@example.com', organization: 'Spodia' }, {
      email: 'hk@example.com',
      orgName: 'Spodia',
    }).reason,
    'account_mismatch',
  );
  assert.equal(
    checkRunAccount({ email: null, organization: null }, { email: 'hk@example.com', orgName: 'Spodia' })
      .reason,
    'not_logged_in',
  );
});

function fakeHandle(messages: unknown[]): QueryHandle {
  return {
    accountInfo: async () => ({ email: 'hk@example.com', organization: 'Spodia' }),
    async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
      for (const m of messages) yield m;
    },
  };
}

test('drainQuery: init의 session_id와 result를 모은다', async () => {
  const outcome = await drainQuery(
    fakeHandle([
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      { type: 'assistant', text: 'hi' },
      { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'sess-1' },
    ]),
  );
  assert.equal(outcome.sessionId, 'sess-1');
  assert.equal(outcome.messages.length, 3);
  assert.equal(outcome.result?.subtype, 'success');
  assert.equal(outcome.error, undefined);
});

test('drainQuery: result 뒤에 예외가 던져져도 result는 돌려준다', async () => {
  const handle: QueryHandle = {
    accountInfo: async () => ({ email: 'hk@example.com', organization: 'Spodia' }),
    async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
      yield { type: 'result', subtype: 'error_max_budget_usd', total_cost_usd: 0.02 };
      throw new Error('boom after result');
    },
  };
  const outcome = await drainQuery(handle);
  assert.equal(outcome.result?.subtype, 'error_max_budget_usd');
  assert.ok(outcome.error instanceof Error);
});

test('runs 기록: insert → finish로 비용 몫이 저장되고, 직전 누적값을 읽을 수 있다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-run-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.prepare(
      `INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`,
    ).run();
    db.prepare(
      `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name)
       VALUES (1, 'hk@example.com|org-1', 'hk', 'hk@example.com', 'Spodia')`,
    ).run();
    db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
    db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'nicement/ai-factory')`).run();
    db.prepare(
      `INSERT INTO goals (id, repo_id, title, body, created_by) VALUES (1, 1, 't', 'b', 1)`,
    ).run();
    const runId = insertRun(db, {
      goalId: 1,
      taskId: null,
      role: 'planner',
      factoryId: 'f1',
      trigger: 'start',
    });
    const result: ResultLike = { subtype: 'success', total_cost_usd: 0.04, session_id: 'sess-9' };
    finishRun(db, runId, {
      sessionId: 'sess-9',
      claudeAccountId: 1,
      accountVerified: true,
      cost: computeRunCost(result, null),
      result,
    });
    const row = db.prepare('SELECT cost_usd, cost_source, session_cost_cum_usd, account_verified FROM runs WHERE id = ?').get(runId) as {
      cost_usd: number;
      cost_source: string;
      session_cost_cum_usd: number;
      account_verified: number;
    };
    assert.equal(row.cost_usd, 0.04);
    assert.equal(row.cost_source, 'first');
    assert.equal(row.session_cost_cum_usd, 0.04);
    assert.equal(row.account_verified, 1);
    assert.equal(prevSessionCumUsd(db, 'sess-9'), 0.04);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
