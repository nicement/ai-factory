import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { insertRun, finishRun, computeRunCost } from '../app/daemon/sessions.ts';
import {
  storeRunMessage,
  markRunHot,
  mergeToolResultFile,
} from '../app/daemon/run_messages.ts';
import {
  archiveRun,
  archiveEligibleRuns,
  readArchivedRun,
  verifyArchive,
  transcriptQuota,
  isArchivable,
} from '../app/daemon/archive.ts';
import { listRunMessages, getOverview } from '../app/web/api.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

function setup(): { db: DatabaseSync; dir: string; transcriptsDir: string; runId: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-archive-test-'));
  const transcriptsDir = path.join(dir, 'transcripts');
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'hk', 'owner@example.com', 'Owner Org')`,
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
  return { db, dir, transcriptsDir, runId };
}

function finish(db: DatabaseSync, runId: number): void {
  finishRun(db, runId, {
    sessionId: 'sess-1',
    claudeAccountId: 1,
    accountVerified: true,
    cost: computeRunCost({ total_cost_usd: 0.02, session_id: 'sess-1' }, null),
    result: { subtype: 'success', total_cost_usd: 0.02, session_id: 'sess-1' },
  });
  markRunHot(db, runId);
}

test('보관: 끝난 run은 gz로 나가고 body는 NULL이 되며 다시 읽힌다', () => {
  const { db, dir, transcriptsDir, runId } = setup();
  try {
    storeRunMessage(db, runId, 0, { type: 'assistant', body: { text: '첫 메시지' } });
    storeRunMessage(db, runId, 1, { type: 'tool_result', body: { text: '결과' } });
    finish(db, runId);
    db.prepare(`UPDATE goals SET status = 'done' WHERE id = 1`).run();
    const result = archiveRun(db, runId, transcriptsDir);
    assert.equal(result.ok, true);
    assert.ok(result.path?.endsWith(`run-${runId}.jsonl.gz`));
    assert.ok(result.sha256?.length === 64);
    assert.ok((result.bytesGz ?? 0) > 0);
    const row = db
      .prepare(`SELECT transcript_state, transcript_sha256, transcript_bytes_gz, message_count FROM runs WHERE id = ?`)
      .get(runId) as { transcript_state: string; transcript_sha256: string; transcript_bytes_gz: number; message_count: number };
    assert.equal(row.transcript_state, 'archived');
    assert.equal(row.transcript_sha256, result.sha256);
    assert.equal(row.message_count, 2);
    const bodies = db
      .prepare(`SELECT body FROM run_messages WHERE run_id = ? ORDER BY seq`)
      .all(runId) as Array<{ body: string | null }>;
    assert.deepEqual(bodies.map((b) => b.body), [null, null]);
    const meta = db
      .prepare(`SELECT seq, type, preview FROM run_messages WHERE run_id = ? ORDER BY seq`)
      .all(runId) as Array<{ seq: number; type: string; preview: string }>;
    assert.equal(meta.length, 2);
    assert.equal(meta[0]?.type, 'assistant');
    const read = readArchivedRun(db, runId, transcriptsDir);
    assert.equal(read.ok, true);
    assert.equal(read.header?.run_id, runId);
    assert.equal(read.header?.goal_id, 1);
    assert.equal(read.header?.claude_account_key, 'k');
    assert.equal(read.messages?.length, 2);
    assert.deepEqual((read.messages?.[0]?.body as { text: string }).text, '첫 메시지');
    assert.equal(read.sha256, result.sha256);
    assert.deepEqual(verifyArchive(db, runId, transcriptsDir), { ok: true });
    const again = archiveRun(db, runId, transcriptsDir);
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'not_archivable');
    const absPath = path.join(transcriptsDir, result.path as string);
    assert.equal(fs.statSync(absPath).mode & 0o777, 0o440);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('보관: 끝나지 않은 run과 최근 run은 보관하지 않는다', () => {
  const { db, dir, transcriptsDir, runId } = setup();
  try {
    storeRunMessage(db, runId, 0, { type: 'assistant', body: { text: '진행 중' } });
    const live = archiveRun(db, runId, transcriptsDir);
    assert.equal(live.ok, false);
    assert.equal(live.reason, 'run_not_ended');
    finish(db, runId);
    const recent = archiveRun(db, runId, transcriptsDir);
    assert.equal(recent.ok, false);
    assert.equal(recent.reason, 'too_recent');
    assert.deepEqual(isArchivable({ transcript_state: 'hot', ended_at: null, goal_status: 'running' }), {
      ok: false,
      reason: 'run_not_ended',
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('보관: 24시간 지난 run은 목표가 끝나지 않아도 보관한다', () => {
  const { db, dir, transcriptsDir, runId } = setup();
  try {
    storeRunMessage(db, runId, 0, { type: 'assistant', body: { text: '오래된 run' } });
    finish(db, runId);
    db.prepare(`UPDATE runs SET ended_at = '2020-01-01 00:00:00' WHERE id = ?`).run(runId);
    const oldMs = Date.parse('2020-01-02T00:00:00Z');
    const result = archiveEligibleRuns(db, transcriptsDir, oldMs);
    assert.deepEqual(result, { archived: [runId], skipped: 0 });
    const row = db.prepare(`SELECT transcript_state FROM runs WHERE id = ?`).get(runId) as {
      transcript_state: string;
    };
    assert.equal(row.transcript_state, 'archived');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('용량: 상한 대비 비율로 ok·warn·block이 갈린다', () => {
  const { db, dir, transcriptsDir, runId } = setup();
  try {
    storeRunMessage(db, runId, 0, { type: 'assistant', body: { text: 'x'.repeat(400) } });
    const quota = transcriptQuota(db, transcriptsDir);
    assert.equal(quota.level, 'ok');
    const usedGb = quota.usedBytes / (1024 * 1024 * 1024);
    db.prepare(`INSERT INTO settings (key, value) VALUES ('transcript_quota_gb', ?)`)
      .run(String(usedGb * 1.2));
    assert.equal(transcriptQuota(db, transcriptsDir).level, 'warn');
    db.prepare(`UPDATE settings SET value = ? WHERE key = 'transcript_quota_gb'`)
      .run(String(usedGb * 1.01));
    assert.equal(transcriptQuota(db, transcriptsDir).level, 'block');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API: 보관된 run 원문은 gz에서 읽혀 해시와 함께 돌아온다', () => {
  const { db, dir, transcriptsDir, runId } = setup();
  try {
    storeRunMessage(db, runId, 0, { type: 'assistant', body: { text: '화면에서 볼 원문' } });
    finish(db, runId);
    db.prepare(`UPDATE goals SET status = 'done' WHERE id = 1`).run();
    const archived = archiveRun(db, runId, transcriptsDir);
    assert.equal(archived.ok, true);
    const res = listRunMessages(db, runId, {}, transcriptsDir);
    assert.equal(res.status, 200);
    const body = res.body as {
      transcript_state: string;
      messages: Array<{ seq: number; body: string }>;
      sha256: string;
      verified: boolean;
    };
    assert.equal(body.transcript_state, 'archived');
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0]?.seq, 0);
    assert.ok((body.messages[0]?.body ?? '').includes('화면에서 볼 원문'));
    assert.equal(body.sha256, archived.sha256);
    assert.equal(body.verified, true);
    const overview = getOverview(db, transcriptsDir);
    const overviewBody = overview.body as { transcript_quota: { level: string } | null };
    assert.equal(overviewBody.transcript_quota?.level, 'ok');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tool-results 합치기: 8MB를 넘는 파일은 앞뒤 1MB만 남긴다', () => {
  const { db, dir, runId } = setup();
  try {
    const big = 'x'.repeat(8 * 1024 * 1024 + 100);
    const stored = mergeToolResultFile(db, runId, 0, { toolUseId: 'tool-1', content: big });
    assert.equal(stored.id > 0, true);
    const row = db
      .prepare(`SELECT body, type, tool_use_id FROM run_messages WHERE run_id = ? AND seq = 0`)
      .get(runId) as { body: string; type: string; tool_use_id: string };
    assert.equal(row.type, 'tool_result_file');
    assert.equal(row.tool_use_id, 'tool-1');
    assert.ok(row.body.includes('중략('));
    assert.ok(Buffer.byteLength(row.body, 'utf-8') < 8 * 1024 * 1024);
    const run = db.prepare(`SELECT tool_result_files FROM runs WHERE id = ?`).get(runId) as {
      tool_result_files: number;
    };
    assert.equal(run.tool_result_files, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
