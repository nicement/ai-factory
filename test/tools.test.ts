import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePlanContract,
  validatePlanSubmission,
  validateBranchForPush,
  checkOnePrPerGoal,
  validateReviewSubmission,
  FACTORY_TOOLS,
} from '../app/daemon/tools.ts';
import type { PlanTaskDraft } from '../app/daemon/tools.ts';

function fullContract(): PlanTaskDraft['contract'] {
  return {
    spec: '회원 탈퇴 시 결제수단을 삭제한다',
    acceptance: '탈퇴 후 결제수단 조회가 0건이다',
    scope_in: ['withdraw.service.ts'],
    scope_out: ['결제수단 재발급'],
    owned_paths: ['src/module/user/withdraw.service.ts'],
    defaults: ['삭제는 soft delete로 한다'],
    verify_cmd: 'pnpm test:unit -- withdraw',
    topics: ['api/user/withdraw'],
  };
}

function task(key: string, owned: string[], depends: string[] = []): PlanTaskDraft {
  return { key, kind: 'implement', title: key, depends_on: depends, contract: fullContract() };
}

test('도구 12개가 모두 있다', () => {
  assert.equal(FACTORY_TOOLS.length, 12);
  assert.ok(FACTORY_TOOLS.includes('submit_plan'));
  assert.ok(FACTORY_TOOLS.includes('open_pr'));
});

test('계획 계약: 비어 있는 필드를 모두 지적한다', () => {
  const errors = validatePlanContract({});
  assert.ok(errors.includes('contract.spec: missing'));
  assert.ok(errors.includes('contract.acceptance: missing'));
  assert.ok(errors.includes('contract.owned_paths: empty'));
  assert.ok(errors.includes('contract.verify_cmd: missing'));
  assert.ok(errors.includes('contract.topics: empty'));
  assert.deepEqual(validatePlanContract(fullContract()), []);
});

test('계획 제출: summary·tasks가 비어 있으면 거부한다', () => {
  assert.ok(validatePlanSubmission({}).includes('tasks: empty'));
  assert.ok(validatePlanSubmission({ tasks: [] }).includes('tasks: empty'));
});

test('계획 제출: 병렬 작업끼리 owned_paths가 겹치면 거부한다', () => {
  const errors = validatePlanSubmission({
    summary: 'x',
    tasks: [task('t1', ['a.ts']), task('t2', ['a.ts'])],
  });
  assert.ok(errors.some((e) => e.includes('owned_paths overlap')));
});

test('계획 제출: 의존하는 작업끼리 owned_paths가 겹쳐도 된다', () => {
  const errors = validatePlanSubmission({
    summary: 'x',
    tasks: [task('t1', ['a.ts']), task('t2', ['a.ts'], ['t1'])],
  });
  assert.deepEqual(errors, []);
});

test('계획 제출: 중복 키와 모르는 의존성을 거부한다', () => {
  const errors = validatePlanSubmission({
    summary: 'x',
    tasks: [task('t1', ['a.ts']), task('t1', ['b.ts']), task('t3', ['c.ts'], ['nope'])],
  });
  assert.ok(errors.some((e) => e.includes('duplicate t1')));
  assert.ok(errors.some((e) => e.includes('unknown nope')));
});

test('push_branch: factory/<공장>/g<목표>- 로 시작하지 않으면 거부한다', () => {
  assert.equal(validateBranchForPush('factory/f1/g12-withdraw', 'f1', 12).ok, true);
  assert.equal(validateBranchForPush('main', 'f1', 12).ok, false);
  assert.equal(validateBranchForPush('factory/f2/g12-withdraw', 'f1', 12).ok, false);
  assert.equal(validateBranchForPush('factory/f1/g13-withdraw', 'f1', 12).ok, false);
});

test('PR은 목표당 하나만 만든다', () => {
  assert.equal(checkOnePrPerGoal(0).ok, true);
  assert.equal(checkOnePrPerGoal(1).ok, false);
});

test('submit_review: verdict와 가정 판정을 검증한다', () => {
  assert.deepEqual(validateReviewSubmission({ verdict: 'pass' }), []);
  assert.deepEqual(validateReviewSubmission({ verdict: 'changes', findings: [{ summary: '고쳐라' }] }), []);
  assert.deepEqual(validateReviewSubmission({ verdict: 'fail', findings: [{ summary: '고쳐라' }] }), []);
  assert.ok(validateReviewSubmission({ verdict: 'maybe' }).length > 0);
  assert.ok(
    validateReviewSubmission({
      verdict: 'changes',
      assumptions: [{ decision_id: 1, verdict: 'maybe' }],
    }).length > 0,
  );
  assert.deepEqual(
    validateReviewSubmission({
      verdict: 'changes',
      findings: [{ summary: '가정을 되돌려라' }],
      assumptions: [{ decision_id: 1, verdict: 'rejected', reason: '가정이 틀렸다' }],
    }),
    [],
  );
  assert.ok(validateReviewSubmission({ verdict: 'changes', findings: [] }).length > 0);
  assert.ok(validateReviewSubmission({ verdict: 'changes' }).length > 0);
});
