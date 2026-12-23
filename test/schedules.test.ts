import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { validateSettingValue } from '../app/shared/settings.ts';
import { LATEST_SCHEMA_VERSION, runGoalStep } from '../app/daemon/main.ts';
import type { LoopDeps } from '../app/daemon/main.ts';
import { nextRunAt, runDueSchedules } from '../app/daemon/schedules.ts';
import { createSchedule, deleteSchedule, listSchedules, patchSchedule, runSchedule } from '../app/web/schedules.ts';
import { digestItem } from '../app/web/push.ts';

function setup(): DatabaseSync {
  const db = openDatabase(':memory:');
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'a', 'a');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'a/b', 'main', 'f1')`);
  return db;
}

const at = (text: string): Date => new Date(text);
const goals = (db: DatabaseSync) => db.prepare(`SELECT id, title, status, schedule_id FROM goals ORDER BY id`).all() as Array<{ id: number; title: string; status: string; schedule_id: number }>;

test('다음 실행 시각: 매일, 평일, 매주, 매달과 짧은 달', () => {
  const next = (repeat: 'daily' | 'weekdays' | 'weekly' | 'monthly', day: number, from: string): string => {
    const date = nextRunAt({ repeat, day, time: '08:30' }, at(from));
    return `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${date.getMinutes()}`;
  };
  assert.equal(next('daily', 1, '2026-12-23T08:29:00'), '12/23 8:30');
  assert.equal(next('daily', 1, '2026-12-23T08:30:00'), '12/24 8:30');
  assert.equal(next('weekdays', 1, '2026-12-25T09:00:00'), '12/28 8:30');
  assert.equal(next('weekly', 1, '2026-12-23T09:00:00'), '12/28 8:30');
  assert.equal(next('monthly', 31, '2027-02-01T00:00:00'), '2/28 8:30');
  assert.equal(next('monthly', 1, '2026-12-23T09:00:00'), '1/1 8:30');
});

test('예약은 밀린 만큼이 아니라 한 번만 만들고, 지난 목표가 남아 있으면 건너뛴다', () => {
  const db = setup();
  const created = createSchedule(db, { body: '의존성을 점검해줘', repo_id: 1, repeat: 'daily', time: '08:00' }, 1, at('2026-12-20T09:00:00'));
  assert.equal(created.status, 201);
  assert.equal(runDueSchedules(db, at('2026-12-20T10:00:00')), 0);
  assert.equal(runDueSchedules(db, at('2026-12-23T09:00:00')), 1);
  assert.equal(runDueSchedules(db, at('2026-12-23T09:01:00')), 0);
  assert.deepEqual(goals(db).map((goal) => [goal.title, goal.status, goal.schedule_id]), [['의존성을 점검해줘 (12/23)', 'queued', 1]]);
  assert.equal(runDueSchedules(db, at('2026-12-24T09:00:00')), 0);
  assert.match(JSON.stringify(listSchedules(db).body), /"last_result":"skipped"/);
  assert.equal(runSchedule(db, 1, 1).status, 400);
  db.exec(`UPDATE goals SET status = 'done'`);
  assert.equal(runDueSchedules(db, at('2026-12-25T09:00:00')), 1);
  db.exec(`UPDATE goals SET status = 'done'`);
  assert.equal(patchSchedule(db, 1, { enabled: false }, 1).status, 200);
  assert.equal(runDueSchedules(db, at('2027-01-25T09:00:00')), 0);
  assert.equal(runSchedule(db, 1, 1).status, 201);
  assert.equal(deleteSchedule(db, 1, 1).status, 200);
  assert.equal(goals(db).length, 3);
});

test('예약 입력이 잘못되면 거절한다', () => {
  const db = setup();
  const base = { body: 'b', repo_id: 1, repeat: 'weekly', day: 1, time: '08:00' };
  assert.equal(createSchedule(db, base, 1).status, 201);
  for (const bad of [{ repeat: 'hourly' }, { time: '24:00' }, { day: 7 }, { repo_id: 9 }, { body: '' }, { repeat: 'monthly', day: 32 }]) {
    assert.equal(createSchedule(db, { ...base, ...bad }, 1).status, 400, JSON.stringify(bad));
  }
});

test('예약한 목표는 자동 승인 설정이어도 승인을 기다린다', async () => {
  const db = setup();
  const plan = JSON.stringify({ deliverable: 'code', summary: 's', tasks: [{ key: 'T1', kind: 'implement', title: 't', depends_on: [], contract: { spec: 's', acceptance: 'a', scope_in: ['README'], scope_out: ['code'], owned_paths: ['README.md'], defaults: ['none'], verify_cmd: 'npm test', topics: ['readme'] } }] });
  db.exec(`INSERT INTO settings (key, value, updated_by) VALUES ('rule_gate_mode', 'off', 1);
    INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status, schedule_id) VALUES (1, 'f1', 1, 't', 'b', 1, 'plan_review', 5), (2, 'f1', 1, 't', 'b', 1, 'plan_review', NULL);
    INSERT INTO runs (id, goal_id, role, factory_id, trigger, ended_at) VALUES (1, 1, 'planner', 'f1', 'start', datetime('now')), (2, 2, 'planner', 'f1', 'start', datetime('now'))`);
  db.prepare(`INSERT INTO plans (goal_id, version, summary, body, run_id, status) VALUES (1, 1, 's', ?, 1, 'proposed'), (2, 1, 's', ?, 2, 'proposed')`).run(plan, plan);
  db.exec(`UPDATE factories SET daily_budget_usd = 0`);
  const deps = { sdk: {}, repoRoot: '/nonexistent', workRoot: '/tmp', expectedAccount: { claudeAccountId: 1 }, executeGit: () => {} } as unknown as LoopDeps;
  assert.equal((await runGoalStep(db, deps, 1)).status, 'plan_review');
  await runGoalStep(db, deps, 2);
  const statuses = db.prepare(`SELECT status FROM plans ORDER BY goal_id`).all() as Array<{ status: string }>;
  assert.deepEqual(statuses.map((row) => row.status), ['proposed', 'approved']);
});

test('아침 요약은 정한 시각 뒤에 지난 하루를 모아 만들고, 알릴 것이 없으면 만들지 않는다', () => {
  const db = setup();
  const now = new Date();
  now.setHours(9, 0, 0, 0);
  assert.equal(digestItem(db, now), null);
  const recent = new Date(now.getTime() - 3 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  db.exec(`INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status) VALUES (1, 'f1', 1, 't', 'b', 1, 'done'), (2, 'f1', 1, 't', 'b', 1, 'plan_review');
    INSERT INTO human_requests (goal_id, kind, prompt) VALUES (2, 'plan_approval', 'p');
    INSERT INTO events (ts, actor_type, goal_id, kind, message) VALUES ('${recent}', 'daemon', 1, 'state', 'ready_to_merge -> done (merged)');
    INSERT INTO runs (goal_id, role, factory_id, trigger, cost_usd, started_at) VALUES (1, 'planner', 'f1', 'start', 1.5, '${recent}')`);
  const item = digestItem(db, now);
  assert.equal(item?.message.title, '오늘 할 일 1개');
  assert.equal(item?.message.body, '지난 하루: 끝난 일 1개 · 비용 $1.50');
  const early = new Date(now);
  early.setHours(8, 29);
  assert.equal(digestItem(db, early), null);
  const evening = new Date(now);
  evening.setHours(20);
  assert.equal(digestItem(db, evening), null);
  db.exec(`INSERT INTO settings (key, value, updated_by) VALUES ('digest_time', '', 1)`);
  assert.equal(digestItem(db, now), null);
  assert.equal(validateSettingValue('digest_time', '07:15').ok, true);
  assert.equal(validateSettingValue('digest_time', '25:00').ok, false);
});
