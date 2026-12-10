import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLsofCommand,
  parseLsofCwdOutput,
  filterWorktreeProcesses,
  killPlan,
  cliTranscriptTargets,
} from '../app/daemon/cleanup.ts';

test('lsof 명령: +D는 쓰지 않는다', () => {
  assert.deepEqual(buildLsofCommand('factory'), [
    'lsof',
    '-a',
    '-u',
    'factory',
    '-d',
    'cwd',
    '-Fpn',
  ]);
});

test('lsof -Fpn 출력을 파싱한다', () => {
  const out = [
    'p1234',
    'cnode',
    'n/Users/Shared/factory/worktrees/f1-g12-t3',
    'p5678',
    'cclaude',
    'n/Users/factory/other',
    '',
  ].join('\n');
  const procs = parseLsofCwdOutput(out);
  assert.equal(procs.length, 2);
  assert.equal(procs[0]?.pid, 1234);
  assert.equal(procs[0]?.command, 'node');
  assert.equal(procs[1]?.cwd, '/Users/factory/other');
});

test('worktree 경로로 시작하는 프로세스만 고른다', () => {
  const procs = parseLsofCwdOutput(
    [
      'p1',
      'cnode',
      'n/Users/Shared/factory/worktrees/f1-g12-t3',
      'p2',
      'cnode',
      'n/Users/Shared/factory/worktrees/f1-g12-t3/sub',
      'p3',
      'cnode',
      'n/Users/Shared/factory/other',
      '',
    ].join('\n'),
  );
  const picked = filterWorktreeProcesses(procs, ['/Users/Shared/factory/worktrees/f1-g12-t3']);
  assert.deepEqual(
    picked.map((p) => p.pid),
    [1, 2],
  );
  assert.deepEqual(killPlan(picked).sigtermPids, [1, 2]);
});

test('CLI 쪽 원문 위치 3곳', () => {
  const targets = cliTranscriptTargets('/Users/factory', '501', 'Users-factory-work');
  assert.equal(targets.sessionDir, '/Users/factory/.claude/projects/Users-factory-work');
  assert.equal(targets.toolResultsDir, '/Users/factory/.claude/projects/Users-factory-work/tool-results');
  assert.equal(targets.tmpDir, '/private/tmp/claude-501/Users-factory-work');
});
