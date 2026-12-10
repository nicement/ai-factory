import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatch } from '../app/daemon/dispatcher.ts';
import type { FactoryLoad } from '../app/daemon/dispatcher.ts';

function load(id: string, activeGoals: number, overrides: Partial<FactoryLoad> = {}): FactoryLoad {
  return { id, status: 'idle', activeGoals, maxConcurrency: 1, enabled: true, ...overrides };
}

test('공장 1이 가득 차면 공장 2를 고른다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f1', 1), load('f2', 0)],
  });
  assert.deepEqual(result, { factoryId: 'f2', reason: 'least_loaded' });
});

test('두 공장이 모두 가득 차면 배분하지 않는다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f1', 1), load('f2', 1)],
  });
  assert.equal(result, null);
});

test('limited 상태의 공장은 배분 후보에서 빠진다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f1', 0, { status: 'limited' }), load('f2', 0)],
  });
  assert.deepEqual(result, { factoryId: 'f2', reason: 'least_loaded' });
});

test('꺼진 공장 2는 배분 후보에서 빠진다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f1', 1), load('f2', 0, { enabled: false })],
  });
  assert.equal(result, null);
});

test('레포 잠금은 가득 찬 공장에도 그대로 적용된다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: 'f1',
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f1', 1), load('f2', 0)],
  });
  assert.deepEqual(result, { factoryId: 'f1', reason: 'repo_lock' });
});

test('담당 공장이 paused면 가장 덜 바쁜 공장으로 간다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: 'f1',
    accountLimited: false,
    factories: [load('f1', 0, { status: 'paused' }), load('f2', 0)],
  });
  assert.deepEqual(result, { factoryId: 'f2', reason: 'least_loaded' });
});

test('동점이면 id가 작은 공장을 고른다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f2', 0), load('f1', 0)],
  });
  assert.deepEqual(result, { factoryId: 'f1', reason: 'least_loaded' });
});

test('계정이 limited면 어느 공장에도 배분하지 않는다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: true,
    factories: [load('f1', 0), load('f2', 0)],
  });
  assert.equal(result, null);
});

test('상한이 2인 공장은 목표 1개가 있어도 후보가 된다', () => {
  const result = dispatch({
    repoId: 1,
    repoLockedFactoryId: null,
    ownerFactoryId: null,
    accountLimited: false,
    factories: [load('f1', 1, { maxConcurrency: 2 }), load('f2', 1)],
  });
  assert.deepEqual(result, { factoryId: 'f1', reason: 'least_loaded' });
});
