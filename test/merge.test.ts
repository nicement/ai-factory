import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { parsePrView, prBranchFromArtifactRef } from '../app/daemon/merge.ts';
import { checkMergeReadyGoals, getGoal } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import type { QueryHandle, SdkQueryFactory } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

test('PR 상태 파싱: MERGED·CLOSED·OPEN·알 수 없음이 갈린다', () => {
  assert.deepEqual(parsePrView('{"state":"MERGED","mergedAt":"2026-12-10T05:00:00Z"}'), {
    state: 'merged',
    mergedAt: '2026-12-10T05:00:00Z',
  });
  assert.deepEqual(parsePrView('{"state":"CLOSED","mergedAt":null}'), {
    state: 'closed',
    mergedAt: null,
  });
  assert.deepEqual(parsePrView('{"state":"OPEN","mergedAt":null}'), {
    state: 'open',
    mergedAt: null,
  });
  assert.deepEqual(parsePrView('not json'), { state: 'unknown', mergedAt: null });
  assert.deepEqual(parsePrView('{"state":"WEIRD"}'), { state: 'unknown', mergedAt: null });
  assert.equal(prBranchFromArtifactRef('pr:factory/f1/g1-readme-line'), 'factory/f1/g1-readme-line');
  assert.equal(prBranchFromArtifactRef('branch'), null);
});

function fakeHandle(): QueryHandle {
  return {
    async accountInfo() {
      return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
    },
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: 'fake-retro-1' };
    },
  };
}

function setup(viewJson: string): {
  db: DatabaseSync;
  dir: string;
  deps: LoopDeps;
  gitCalls: string[][];
  viewCalls: Array<[string, string | undefined]>;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-merge-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(
    `INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'owner@example.com|org-1', 'owner', 'owner@example.com', 'Owner Org')`,
  ).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
  db.prepare(`INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main')`).run();
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status, factory_id) VALUES (1, 1, 't', 'b', 1, 'ready_to_merge', 'f1')`,
  ).run();
  db.prepare(
    `INSERT INTO artifacts (goal_id, kind, ref, note) VALUES (1, 'pr', 'pr:factory/f1/g1-readme-line', 't')`,
  ).run();
  const gitCalls: string[][] = [];
  const viewCalls: Array<[string, string | undefined]> = [];
  const sdk: SdkQueryFactory = { query: () => fakeHandle() };
  const deps: LoopDeps = {
    sdk,
    repoRoot: dir,
    workRoot: dir,
    expectedAccount: { email: 'owner@example.com', orgName: 'Owner Org', claudeAccountId: 1 },
    viewPr: (target, repo) => {
      viewCalls.push([target, repo]);
      return viewJson;
    },
    executeGit: (argv) => {
      gitCalls.push(argv);
    },
  };
  return { db, dir, deps, gitCalls, viewCalls };
}

test('merge 감지: MERGED면 done이 되고 worktree 제거와 회고 run이 돈다', async () => {
  const { db, dir, deps, gitCalls, viewCalls } = setup('{"state":"MERGED","mergedAt":"2026-12-10T05:00:00Z"}');
  try {
    const summary = await checkMergeReadyGoals(db, deps);
    assert.deepEqual(summary, { checked: 1, merged: 1, closed: 0, open: 0, unknown: 0 });
    assert.deepEqual(viewCalls, [['factory/f1/g1-readme-line', 'practice/repo']]);
    assert.equal(getGoal(db, 1)?.status, 'done');
    const finished = db.prepare(`SELECT finished_at FROM goals WHERE id = 1`).get() as {
      finished_at: string | null;
    };
    assert.ok(finished.finished_at !== null);
    const event = db
      .prepare(`SELECT kind, message FROM events WHERE goal_id = 1 AND kind = 'merge'`)
      .get() as { kind: string; message: string };
    assert.ok(event.message.includes('factory/f1/g1-readme-line'));
    assert.deepEqual(gitCalls, []);
    const retro = db
      .prepare(`SELECT trigger, role FROM runs WHERE goal_id = 1 AND trigger = 'retro'`)
      .get() as { trigger: string; role: string } | undefined;
    assert.equal(retro?.role, 'planner');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('merge 감지: 닫힌 PR은 waiting_human이 되고 질문이 생긴다', async () => {
  const { db, dir, deps } = setup('{"state":"CLOSED","mergedAt":null}');
  try {
    const summary = await checkMergeReadyGoals(db, deps);
    assert.deepEqual(summary, { checked: 1, merged: 0, closed: 1, open: 0, unknown: 0 });
    assert.equal(getGoal(db, 1)?.status, 'waiting_human');
    const request = db
      .prepare(`SELECT kind, status FROM human_requests WHERE goal_id = 1`)
      .get() as { kind: string; status: string };
    assert.equal(request.kind, 'question');
    assert.equal(request.status, 'open');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('merge 감지: 열린 PR과 알 수 없는 응답은 ready_to_merge에 머문다', async () => {
  const open = setup('{"state":"OPEN","mergedAt":null}');
  try {
    const summary = await checkMergeReadyGoals(open.db, open.deps);
    assert.deepEqual(summary, { checked: 1, merged: 0, closed: 0, open: 1, unknown: 0 });
    assert.equal(getGoal(open.db, 1)?.status, 'ready_to_merge');
  } finally {
    open.db.close();
    fs.rmSync(open.dir, { recursive: true, force: true });
  }
  const broken = setup('not json');
  try {
    const summary = await checkMergeReadyGoals(broken.db, broken.deps);
    assert.deepEqual(summary, { checked: 1, merged: 0, closed: 0, open: 0, unknown: 1 });
    assert.equal(getGoal(broken.db, 1)?.status, 'ready_to_merge');
  } finally {
    broken.db.close();
    fs.rmSync(broken.dir, { recursive: true, force: true });
  }
});
