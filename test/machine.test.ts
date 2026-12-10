import test from 'node:test';
import assert from 'node:assert/strict';
import { transition, taskTransition, dependenciesDone, MAX_FIX_ROUNDS } from '../app/daemon/machine.ts';

test('주 흐름: draft → queued → planning → plan_review → running → reviewing → ready_to_merge → done', () => {
  assert.equal(transition('draft', 'start').to, 'queued');
  assert.equal(transition('queued', 'dispatch').to, 'planning');
  assert.equal(transition('planning', 'submit_plan').to, 'plan_review');
  assert.equal(transition('plan_review', 'approve').to, 'running');
  assert.equal(transition('running', 'all_done_pr').to, 'reviewing');
  assert.equal(transition('reviewing', 'review_pass').to, 'ready_to_merge');
  assert.equal(transition('ready_to_merge', 'merged').to, 'done');
});

test('계획 반려: plan_review → planning (version+1은 데몬이 처리)', () => {
  const r = transition('plan_review', 'reject');
  assert.equal(r.ok, true);
  assert.equal(r.to, 'planning');
});

test('리뷰 changes: fix_rounds<2면 fixing, 2면 waiting_human', () => {
  assert.equal(transition('reviewing', 'review_changes', { fixRounds: 0 }).to, 'fixing');
  assert.equal(transition('reviewing', 'review_changes', { fixRounds: 1 }).to, 'fixing');
  assert.equal(transition('reviewing', 'review_changes', { fixRounds: 2 }).to, 'waiting_human');
  assert.equal(transition('fixing', 'fix_done').to, 'reviewing');
});

test('일시정지/재개: 어느 상태에서든 pause, resume은 이전 상태로', () => {
  assert.equal(transition('running', 'pause').to, 'paused');
  assert.equal(transition('paused', 'resume', { resumeTo: 'running' }).to, 'running');

  assert.equal(transition('paused', 'resume').ok, false);
});

test('한도: 실행 중에만 limited, 풀리면 이전 상태로', () => {
  assert.equal(transition('running', 'limit').to, 'limited');
  assert.equal(transition('limited', 'limit_recovered', { resumeTo: 'running' }).to, 'running');
  assert.equal(transition('draft', 'limit').ok, false);
});

test('한도: planning과 plan_review에서도 limited가 된다', () => {
  assert.equal(transition('planning', 'limit').to, 'limited');
  assert.equal(transition('plan_review', 'limit').to, 'limited');
  assert.equal(transition('queued', 'limit').ok, false);
});

test('escalate: planning과 plan_review에서도 waiting_human이 된다', () => {
  assert.equal(transition('planning', 'escalate').to, 'waiting_human');
  assert.equal(transition('plan_review', 'escalate').to, 'waiting_human');
  assert.equal(transition('queued', 'escalate').ok, false);
});

test('retry: failed나 waiting_human에서만 resumeTo로 돌아간다', () => {
  assert.equal(transition('failed', 'retry', { resumeTo: 'planning' }).to, 'planning');
  assert.equal(transition('waiting_human', 'retry', { resumeTo: 'running' }).to, 'running');
  assert.equal(transition('failed', 'retry').ok, false);
  assert.equal(transition('running', 'retry', { resumeTo: 'running' }).ok, false);
});

test('fix rounds cap is a named constant', () => {
  assert.equal(MAX_FIX_ROUNDS, 2);
  assert.equal(transition('reviewing', 'review_changes', { fixRounds: MAX_FIX_ROUNDS }).to, 'waiting_human');
});

test('dependenciesDone: 같은 단계의 미완료 의존성만 막는다', () => {
  const tasks = [
    { key: 'a', status: 'done', depends_on: '[]' },
    { key: 'b', status: 'todo', depends_on: '["a"]' },
    { key: 'c', status: 'todo', depends_on: '["b"]' },
    { key: 'v', status: 'todo', depends_on: '["a"]' },
  ];
  assert.equal(dependenciesDone(tasks, tasks[1] as { depends_on: string | null }), true);
  assert.equal(dependenciesDone(tasks, tasks[2] as { depends_on: string | null }), false);
  assert.equal(dependenciesDone(tasks, { depends_on: 'not json' }), false);
  assert.equal(dependenciesDone(tasks, { depends_on: '["missing-key"]' }), true);
  assert.equal(dependenciesDone(tasks, { depends_on: null }), true);
});

test('잘못된 전이는 거부한다. 종단 상태에서는 아무것도 안 된다', () => {
  assert.equal(transition('draft', 'approve').ok, false);
  assert.equal(transition('draft', 'approve').to, 'draft');
  assert.equal(transition('done', 'start').ok, false);
  assert.equal(transition('cancelled', 'start').ok, false);
  assert.equal(transition('running', 'cancel').to, 'cancelled');
});

test('작업 상태: todo → running → done, blocked가 풀리면 todo', () => {
  assert.equal(taskTransition('todo', 'start').to, 'running');
  assert.equal(taskTransition('running', 'block').to, 'blocked');
  assert.equal(taskTransition('blocked', 'unblock').to, 'todo');
  assert.equal(taskTransition('todo', 'done').ok, false);
});
