import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { getGoal, setGoalStatus } from '../app/daemon/core.ts';
import { validatePlanSubmission } from '../app/daemon/tools.ts';
import type { PlanTaskDraft } from '../app/daemon/tools.ts';
import { classifyRunLiveness } from '../app/shared/liveness.ts';
import { parseNumstatZ } from '../app/web/kanban.ts';
import { scanCleanupCandidates } from '../app/daemon/cleanup.ts';
import { runSession, isDeferredOutcome } from '../app/daemon/runsession.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

function setup(): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-orca-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
  db.prepare(`INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'k', 'hk')`).run();
  db.prepare(`INSERT INTO factories (id, label, expected_account_id, daily_budget_usd) VALUES ('f1', 'f1', 1, 0)`).run();
  db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'practice/repo')`).run();
  db.prepare(
    `INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status) VALUES (1, 'f1', 1, 't', 'b', 1, 'running')`,
  ).run();
  return { db, dir };
}

test('CAS: 오래된 목표 스냅샷은 상태를 덮어쓰지 못하고 이벤트도 남기지 않는다', () => {
  const { db, dir } = setup();
  try {
    const stale = getGoal(db, 1);
    assert.ok(stale);
    const paused = setGoalStatus(db, stale, 'pause');
    assert.equal(paused.ok, true);
    const eventsBefore = db.prepare(`SELECT COUNT(*) AS c FROM events`).get() as { c: number };
    const conflict = setGoalStatus(db, stale, 'cancel');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'state_conflict');
    assert.equal(conflict.to, 'paused');
    assert.equal(getGoal(db, 1)?.status, 'paused');
    const eventsAfter = db.prepare(`SELECT COUNT(*) AS c FROM events`).get() as { c: number };
    assert.equal(eventsAfter.c, eventsBefore.c);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CAS ABA: running으로 돌아와도 옛 스냅샷은 version이 달라 거부된다', () => {
  const { db, dir } = setup();
  try {
    const stale = getGoal(db, 1);
    assert.ok(stale);
    assert.equal(setGoalStatus(db, stale, 'pause').ok, true);
    const paused = getGoal(db, 1);
    assert.ok(paused);
    assert.equal(setGoalStatus(db, paused, 'resume', { resumeTo: 'running' }).ok, true);
    const conflict = setGoalStatus(db, stale, 'pause');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'state_conflict');
    assert.equal(getGoal(db, 1)?.status, 'running');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function planTask(key: string, depends: string[] = []): PlanTaskDraft {
  return {
    key,
    kind: 'implement',
    title: key,
    depends_on: depends,
    contract: {
      spec: 's',
      acceptance: 'a',
      scope_in: [`src/${key}.ts`],
      scope_out: ['x'],
      owned_paths: [`src/${key}.ts`],
      defaults: ['d'],
      verify_cmd: 'npm test',
      topics: ['t'],
    },
  };
}

test('계획 검증: 의존성 순환은 경로와 함께 거부하고 다이아몬드는 통과한다', () => {
  const cycle = validatePlanSubmission({
    summary: 'x',
    tasks: [planTask('a', ['b']), planTask('b', ['a'])],
  });
  assert.ok(cycle.some((e) => e.includes('dependency cycle')));
  const diamond = validatePlanSubmission({
    summary: 'x',
    tasks: [planTask('a'), planTask('b', ['a']), planTask('c', ['a']), planTask('d', ['b', 'c'])],
  });
  assert.deepEqual(diamond, []);
});

test('liveness: live, stale, unverifiable, exited를 구분한다', () => {
  const now = Date.parse('2026-12-15T04:00:00Z');
  assert.equal(
    classifyRunLiveness({ started_at: '2026-12-15 03:50:00', last_at: '2026-12-15 03:59:00' }, now).liveness,
    'live',
  );
  assert.equal(
    classifyRunLiveness({ started_at: '2026-12-15 03:00:00', last_at: '2026-12-15 03:30:00' }, now).liveness,
    'stale',
  );
  assert.equal(
    classifyRunLiveness({ started_at: '2026-12-15 03:59:00', last_at: null }, now).liveness,
    'unverifiable',
  );
  assert.equal(
    classifyRunLiveness({ ended_at: '2026-12-15 03:59:00', last_at: '2026-12-15 03:59:00' }, now).liveness,
    'exited',
  );
});

test('diff manifest 파싱: rename, binary, 공백 경로를 다룬다', () => {
  const out = '3\t1\tsrc/a file.ts\u0000-\t-\timg/logo.png\u00002\t0\t\u0000old/name.ts\u0000new/name.ts\u0000';
  const files = parseNumstatZ(out);
  assert.equal(files.length, 3);
  assert.equal(files[0]?.file, 'src/a file.ts');
  assert.equal(files[0]?.additions, 3);
  assert.equal(files[1]?.binary, true);
  assert.equal(files[2]?.file, 'new/name.ts');
  assert.equal(files[2]?.renamed_from, 'old/name.ts');
});

test('정리 후보 스캔: 완료+깨끗함만 safe, 취소·고아 폴더는 보류다', () => {
  const { db, dir } = setup();
  try {
    const workRoot = path.join(dir, 'data', 'worktrees');
    const doneDir = path.join(workRoot, 'worktrees', 'f1-g1-t1');
    const cancelledDir = path.join(workRoot, 'worktrees', 'f1-g2-t2');
    const orphanDir = path.join(workRoot, 'worktrees', 'f1-g99-t9');
    fs.mkdirSync(doneDir, { recursive: true });
    fs.mkdirSync(cancelledDir, { recursive: true });
    fs.mkdirSync(orphanDir, { recursive: true });
    db.prepare(`UPDATE goals SET status = 'done' WHERE id = 1`).run();
    db.prepare(
      `INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status) VALUES (2, 'f1', 1, 't2', 'b', 1, 'cancelled')`,
    ).run();
    db.prepare(
      `INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now'))`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (1, 1, 1, 's', '{}', 1, 'approved')`,
    ).run();
    db.prepare(
      `INSERT INTO plans (id, goal_id, version, summary, body, run_id, status) VALUES (2, 2, 1, 's', '{}', 1, 'approved')`,
    ).run();
    db.prepare(
      `INSERT INTO tasks (id, goal_id, plan_id, key, kind, title, contract, depends_on, status, worktree_path)
       VALUES (1, 1, 1, 'a', 'implement', 'a', '{}', '[]', 'done', 'worktrees/f1-g1-t1')`,
    ).run();
    db.prepare(
      `INSERT INTO tasks (id, goal_id, plan_id, key, kind, title, contract, depends_on, status, worktree_path)
       VALUES (2, 2, 2, 'b', 'implement', 'b', '{}', '[]', 'cancelled', 'worktrees/f1-g2-t2')`,
    ).run();
    const candidates = scanCleanupCandidates(db, workRoot, () => false);
    const done = candidates.find((c) => c.task_id === 1);
    const cancelled = candidates.find((c) => c.task_id === 2);
    const orphan = candidates.find((c) => c.kind === 'orphan_dir');
    assert.equal(done?.safe, true);
    assert.equal(cancelled?.safe, false);
    assert.ok(cancelled?.blockers.includes('goal_not_done'));
    assert.equal(orphan?.safe, false);
    assert.ok(orphan?.blockers.includes('orphan_no_db_record'));
    const dirty = scanCleanupCandidates(db, workRoot, () => true);
    assert.equal(dirty.find((c) => c.task_id === 1)?.safe, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('circuit breaker: 일일 예산 소진은 limited가 아니라 deferral이다', async () => {
  const { db, dir } = setup();
  try {
    const outcome = await runSession(
      db,
      {
        workRoot: dir,
        repoRoot: dir,
        expectedAccount: { claudeAccountId: 1, email: null, orgName: null },
      } as never,
      {
        goalId: 1,
        taskId: null,
        role: 'planner',
        factoryId: 'f1',
        trigger: 'start',
        prompt: 'plan',
      },
    );
    assert.equal(outcome.limited, false);
    assert.equal(outcome.blockedUnit, 'factory_daily_budget');
    assert.equal(isDeferredOutcome(outcome), true);
    const account = db
      .prepare(`SELECT limit_status FROM claude_accounts WHERE id = 1`)
      .get() as { limit_status: string };
    assert.notEqual(account.limit_status, 'limited');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
