import test from 'node:test';
import assert from 'node:assert/strict';
import {
  slugify,
  branchName,
  worktreePath,
  buildFetchCommand,
  buildWorktreeAddCommand,
  buildPushCommand,
  buildPrCreateCommand,
  buildPrViewCommand,
} from '../app/daemon/git.ts';

test('브랜치와 worktree 이름 규칙', () => {
  assert.equal(branchName('f1', 12, '회원 탈퇴 시 결제수단 삭제'), 'factory/f1/g12-회원-탈퇴-시-결제수단-삭제');
  assert.equal(worktreePath('f1', 12, 3), 'worktrees/f1-g12-t3');
});

test('slugify: 빈 제목은 task로', () => {
  assert.equal(slugify('!!!'), 'task');
  assert.equal(slugify('Add login'), 'add-login');
});

test('worktree 생성 명령: fetch 다음 worktree add -b origin/<default>', () => {
  assert.deepEqual(buildFetchCommand('/repos/x'), ['git', '-C', '/repos/x', 'fetch']);
  assert.deepEqual(
    buildWorktreeAddCommand('/repos/x', 'worktrees/f1-g12-t3', 'factory/f1/g12-withdraw', 'main'),
    [
      'git',
      '-C',
      '/repos/x',
      'worktree',
      'add',
      'worktrees/f1-g12-t3',
      '-b',
      'factory/f1/g12-withdraw',
      'origin/main',
    ],
  );
});

test('push와 PR 생성은 데몬만 실행한다. 세션이 부르면 예외', () => {
  assert.deepEqual(buildPushCommand('factory/f1/g12-x', 'daemon'), [
    'git',
    'push',
    'origin',
    'factory/f1/g12-x',
  ]);
  assert.throws(() => buildPushCommand('factory/f1/g12-x', 'session'), /daemon-only/);
  assert.deepEqual(
    buildPrCreateCommand('t', 'b', 'main', 'daemon', 'owner/repo', 'factory/f1/g1-x'),
    ['gh', 'pr', 'create', '-R', 'owner/repo', '--base', 'main', '--head', 'factory/f1/g1-x', '--title', 't', '--body', 'b'],
  );
  assert.throws(() => buildPrCreateCommand('t', 'b', 'main', 'session'), /daemon-only/);
});

test('PR 조회는 대상 레포를 지정한다', () => {
  assert.deepEqual(buildPrViewCommand('factory/f1/g1-x', 'owner/repo'), [
    'gh',
    'pr',
    'view',
    '-R',
    'owner/repo',
    '--json',
    'state,mergedAt,url',
    '--',
    'factory/f1/g1-x',
  ]);
  assert.throws(() => buildPrViewCommand('-x', 'owner/repo'), /must not start with -/);
});
