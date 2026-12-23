import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { extractToolCalls, runSession } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { buildCodexArgs, createCodexParser, parseCodexEvent } from '../app/daemon/providers/codex.ts';
import type { QueryRequest } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const SERVER = fileURLToPath(new URL('../app/daemon/factory-mcp-stdio.ts', import.meta.url));

function setup(): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-codex-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'o@e', 'Org');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main');
    INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'planning', 'f1');
    INSERT INTO decisions (goal_id, topic, choice, source, status) VALUES (1, '색상', '파랑', 'human', 'active');`);
  return { db, dir };
}

test('Codex 인자: 새 세션과 이어가기, 읽기 전용, 도구 서버', () => {
  const fresh = buildCodexArgs({ prompt: '- hi', readOnly: true, model: 'sonnet', factoryContext: { dbPath: '/d/f.db', goalId: 7 } });
  assert.deepEqual(fresh.slice(0, 2), ['exec', '--json']);
  assert.ok(fresh.includes('sandbox_mode="read-only"'));
  assert.ok(fresh.includes('mcp_servers.factory.env.FACTORY_GOAL_ID="7"'));
  assert.ok(fresh.includes('mcp_servers.factory.default_tools_approval_mode="approve"'));
  assert.equal(fresh.includes('--model'), false);
  assert.deepEqual(fresh.slice(-2), ['--', '- hi']);
  const resumed = buildCodexArgs({ prompt: 'next', sessionId: 'abc' });
  assert.deepEqual(resumed.slice(0, 3), ['exec', 'resume', '--json']);
  assert.ok(resumed.includes('sandbox_mode="workspace-write"'));
  assert.deepEqual(resumed.slice(-3), ['--', 'abc', 'next']);
});

test('Codex 이벤트: 성공한 공장 도구만 도구 호출로 바꾼다', () => {
  const item = (extra: Record<string, unknown>): string =>
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'i', type: 'mcp_tool_call', server: 'factory', tool: 'submit_plan', arguments: { summary: 's' }, status: 'completed', error: null, ...extra },
    });
  assert.deepEqual(extractToolCalls(parseCodexEvent(item({}))), [{ name: 'submit_plan', input: { summary: 's' } }]);
  assert.deepEqual(extractToolCalls(parseCodexEvent(item({ status: 'failed' }))), []);
  assert.deepEqual(extractToolCalls(parseCodexEvent(item({ server: 'other' }))), []);
  assert.deepEqual(extractToolCalls(parseCodexEvent(item({ result: { isError: true } }))), []);
  assert.deepEqual(parseCodexEvent('{"type":"thread.started","thread_id":"t1"}'), { type: 'system', subtype: 'init', session_id: 't1' });
  const parse = createCodexParser();
  parse('{"type":"item.completed","item":{"type":"agent_message","text":"답변"}}');
  assert.equal((parse('{"type":"turn.completed","usage":{}}') as Record<string, unknown>)['result'], '답변');
  const failed = parse('{"type":"turn.failed","error":{"message":"limit"}}') as Record<string, unknown>;
  assert.equal(failed['is_error'], true);
  assert.equal(failed['result'], 'limit');
});

test('도구 서버: 스키마를 알리고 잘못된 입력을 거절하고 실제 결정을 돌려준다', () => {
  const { db, dir } = setup();
  try {
    const messages = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'lookup_decisions', arguments: { topic: '색상' } } },
      { id: 4, method: 'tools/call', params: { name: 'submit_plan', arguments: {} } },
      { id: 5, method: 'tools/call', params: { name: 'submit_review', arguments: { verdict: 'pass' } } },
    ];
    const out = spawnSync(process.execPath, [SERVER], {
      input: messages.map((message) => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n',
      encoding: 'utf-8',
      env: { ...process.env, FACTORY_DB_PATH: path.join(dir, 'test.db'), FACTORY_GOAL_ID: '1' },
    });
    const replies = out.stdout.trim().split('\n').map((line) => JSON.parse(line) as { id: number; result: Record<string, never> });
    assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3, 4, 5]);
    const text = JSON.stringify(replies);
    assert.match(text, /"required":\["summary","tasks"\]/);
    assert.match(JSON.stringify(replies[2]), /색상: 파랑/);
    assert.equal(replies[3]?.result['isError'], true);
    assert.equal(replies[4]?.result['isError'], false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('제공자: 다른 제공자의 세션은 잇지 않고, 계획을 낼 수 없는 제공자는 Claude로 바꾼다', async () => {
  const { db, dir } = setup();
  try {
    db.exec(`INSERT INTO settings (key, value) VALUES ('provider_planner', 'gemini');
      INSERT INTO sessions (id, goal_id, role, factory_id) VALUES ('codex-1', 1, 'planner', 'f1'), ('claude-1', 1, 'planner', 'f1');
      INSERT INTO runs (goal_id, session_id, role, factory_id, trigger, provider, ended_at) VALUES
        (1, 'codex-1', 'planner', 'f1', 'start', 'codex', datetime('now')), (1, 'claude-1', 'planner', 'f1', 'start', 'claude', datetime('now'));`);
    const requests: QueryRequest[] = [];
    const deps: LoopDeps = {
      sdk: {
        query(request) {
          requests.push(request);
          return {
            accountInfo: async () => ({ email: 'o@e', organization: 'Org' }),
            async *[Symbol.asyncIterator]() {
              yield { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 'x' };
            },
          };
        },
      },
      repoRoot: dir,
      workRoot: dir,
      expectedAccount: { email: 'o@e', orgName: 'Org', claudeAccountId: 1 },
    };
    const input = { goalId: 1, taskId: null, role: 'planner', factoryId: 'f1', trigger: 'start', prompt: 'x' } as const;
    await runSession(db, deps, { ...input, sessionId: 'codex-1' });
    await runSession(db, deps, { ...input, sessionId: 'claude-1' });
    assert.deepEqual(requests.map((request) => request.sessionId), [undefined, 'claude-1']);
    assert.equal(requests[0]?.readOnly, true);
    const events = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'provider'`).get() as { c: number };
    assert.equal(events.c, 2);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex 토큰: 이어간 세션은 늘어난 만큼만 기록한다', async () => {
  const { db, dir } = setup();
  const bin = path.join(dir, 'bin');
  const oldPath = process.env['PATH'];
  try {
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'codex'),
      `#!/bin/sh\nn=100; [ "$2" = resume ] && n=250\necho '{"type":"thread.started","thread_id":"t1"}'\necho "{\\"type\\":\\"turn.completed\\",\\"usage\\":{\\"input_tokens\\":$n,\\"output_tokens\\":$n}}"\n`,
      { mode: 0o755 },
    );
    process.env['PATH'] = `${bin}:${oldPath}`;
    db.exec(`INSERT INTO settings (key, value) VALUES ('provider_planner', 'codex')`);
    const deps = { sdk: { query: () => assert.fail('claude must not run') }, repoRoot: dir, workRoot: dir, expectedAccount: { email: 'o@e', orgName: 'Org', claudeAccountId: 1 } } as unknown as LoopDeps;
    const input = { goalId: 1, taskId: null, role: 'planner', factoryId: 'f1', trigger: 'start', prompt: 'x' } as const;
    const first = await runSession(db, deps, input);
    assert.equal(first.sessionId, 't1');
    await runSession(db, deps, { ...input, sessionId: 't1' });
    const rows = db.prepare(`SELECT input_tokens AS t FROM runs ORDER BY id`).all() as Array<{ t: number }>;
    assert.deepEqual(rows.map((row) => row.t), [100, 150]);
  } finally {
    process.env['PATH'] = oldPath;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
