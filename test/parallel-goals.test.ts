import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { getGoal, runLoop, runVerifyCommand } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

function setup(goals: number): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-parallel-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'o@e', 'Org');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch) VALUES (1, 'practice/repo', 'main');`);
  for (let id = 1; id <= goals; id++) addGoal(db, id);
  return { db, dir };
}

function addGoal(db: DatabaseSync, id: number): void {
  db.prepare(
    `INSERT INTO goals (id, repo_id, title, body, created_by, status) VALUES (?, 1, ?, 'b', 1, 'queued')`,
  ).run(id, `goal-${id}`);
}

function makeDeps(dir: string, onSession: (title: string) => Promise<void>): LoopDeps {
  return {
    sdk: {
      query(request) {
        const title = /goal-\d+/.exec(request.prompt)?.[0] ?? '';
        return {
          accountInfo: async () => ({ email: 'o@e', organization: 'Org' }),
          async *[Symbol.asyncIterator]() {
            await onSession(title);
            yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: `s-${title}` };
          },
        };
      },
    },
    repoRoot: dir,
    workRoot: dir,
    expectedAccount: { email: 'o@e', orgName: 'Org', claudeAccountId: 1 },
  };
}

function close(t: { db: DatabaseSync; dir: string }): void {
  t.db.close();
  fs.rmSync(t.dir, { recursive: true, force: true });
}

test('여러 목표의 세션이 동시에 돈다', async () => {
  const t = setup(3);
  try {
    let active = 0;
    let peak = 0;
    let release = (): void => {};
    const all = new Promise<void>((resolve) => (release = resolve));
    const summary = await runLoop(t.db, makeDeps(t.dir, async () => {
      active += 1;
      peak = Math.max(peak, active);
      if (active === 3) release();
      await Promise.race([all, new Promise((resolve) => setTimeout(resolve, 3000))]);
      active -= 1;
    }));
    assert.equal(peak, 3);
    assert.equal(summary.advanced, 3);
  } finally {
    close(t);
  }
});

test('실행 중에 등록한 목표도 앞 목표가 끝나기 전에 시작한다', async () => {
  const t = setup(2);
  try {
    let second = (): void => {};
    const secondStarted = new Promise<void>((resolve) => (second = resolve));
    const order: string[] = [];
    await runLoop(t.db, makeDeps(t.dir, async (title) => {
      order.push(`start ${title}`);
      if (title === 'goal-1') {
        addGoal(t.db, 3);
        await Promise.race([secondStarted, new Promise((resolve) => setTimeout(resolve, 8000))]);
      }
      if (title === 'goal-3') second();
      order.push(`end ${title}`);
    }));
    assert.ok(order.indexOf('start goal-3') < order.indexOf('end goal-1'), order.join(', '));
  } finally {
    close(t);
  }
});

test('한 목표가 실패해도 다른 목표는 계속하고, 공장 정지는 모두 끊는다', async () => {
  const t = setup(2);
  try {
    const running = runLoop(t.db, makeDeps(t.dir, () => new Promise(() => {})));
    await new Promise((resolve) => setTimeout(resolve, 100));
    t.db.prepare(`INSERT INTO controls (factory_id, action, requested_by) VALUES ('f1', 'stop', 1)`).run();
    await running;
    assert.equal(getGoal(t.db, 1)?.status, 'cancelled');
    assert.equal(getGoal(t.db, 2)?.status, 'cancelled');
  } finally {
    close(t);
  }
});

test('검증 명령은 데몬을 막지 않고 중단할 수 있다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-verify-async-'));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'sleep 20' } }));
    const stopper = new AbortController();
    const started = Date.now();
    setTimeout(() => stopper.abort(), 1000);
    const result = await runVerifyCommand('npm test', dir, stopper.signal);
    assert.equal(result.ok, false);
    assert.ok(Date.now() - started < 10000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
