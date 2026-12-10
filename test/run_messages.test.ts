import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  storeRunMessage,
  markRunHot,
  archiveRun,
  listRunMessages,
} from '../app/daemon/run_messages.ts';
import { openDatabase, applyMigration } from '../app/shared/db.ts';
import { insertRun } from '../app/daemon/sessions.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

function setup(): { db: ReturnType<typeof openDatabase>; dir: string; runId: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-msg-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyMigration(db, 1, MIGRATION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'k', 'hk')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'nicement/ai-factory')`).run();
  db.prepare(`INSERT INTO goals (id, repo_id, title, body, created_by) VALUES (1, 1, 't', 'b', 1)`).run();
  const runId = insertRun(db, {
    goalId: 1,
    taskId: null,
    role: 'implement',
    factoryId: 'f1',
    trigger: 'start',
  });
  return { db, dir, runId };
}

test('메시지는 가린 뒤 저장되고, preview는 앞 300자다', () => {
  const { db, dir, runId } = setup();
  try {
    const longBody = { text: `token ghp_${'a'.repeat(36)} ` + 'x'.repeat(500) };
    const stored = storeRunMessage(db, runId, 0, { type: 'tool_result', body: longBody });
    assert.ok(stored.redactions >= 1);
    assert.ok(stored.kinds.includes('github_token'));
    const rows = listRunMessages(db, runId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.type, 'tool_result');
    assert.ok((rows[0]?.preview?.length ?? 0) <= 300);
    assert.ok(!(rows[0]?.preview ?? '').includes('ghp_'));
    const raw = db
      .prepare('SELECT body FROM run_messages WHERE run_id = ? AND seq = 0')
      .get(runId) as { body: string };
    assert.ok(!raw.body.includes('ghp_'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run이 끝나면 transcript_state가 live에서 hot으로 바뀐다', () => {
  const { db, dir, runId } = setup();
  try {
    const before = db.prepare('SELECT transcript_state FROM runs WHERE id = ?').get(runId) as {
      transcript_state: string;
    };
    assert.equal(before.transcript_state, 'live');
    markRunHot(db, runId);
    const after = db.prepare('SELECT transcript_state FROM runs WHERE id = ?').get(runId) as {
      transcript_state: string;
    };
    assert.equal(after.transcript_state, 'hot');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('보관 처리(gz)는 M3다. 지금은 m3_todo를 돌려준다', () => {
  const { db, dir, runId } = setup();
  try {
    assert.deepEqual(archiveRun(db, runId), { ok: false, reason: 'm3_todo' });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
