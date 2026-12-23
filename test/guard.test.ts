import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildGuardHooks, buildSessionSandbox, gitCommonDir, sessionEnv } from '../app/daemon/guard.ts';
import { buildSdkToolGuard, isDeniedToolCall } from '../app/daemon/sessions.ts';
import { scrubbedVerifyEnv } from '../app/daemon/main.ts';

function makeWorktree(): { dir: string; work: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-guard-test-'));
  const work = path.join(dir, 'work');
  fs.mkdirSync(path.join(work, 'config'), { recursive: true });
  fs.writeFileSync(path.join(work, 'config', 'server.key'), 'x');
  fs.symlinkSync('/etc', path.join(work, 'outside'));
  return { dir, work };
}

test('guard: worktree 밖 경로와 비밀 파일을 막는다', () => {
  const { dir, work } = makeWorktree();
  try {
    const denied: Array<[string, unknown]> = [
      ['Read', { file_path: '/etc/passwd' }],
      ['Read', { file_path: '../../../etc/passwd' }],
      ['Read', { file_path: 'outside/passwd' }],
      ['Read', { file_path: '~/.ssh/config' }],
      ['Read', { file_path: '.env' }],
      ['Read', { file_path: path.join(work, 'config', 'server.key') }],
      ['Write', { file_path: '../other/file.ts' }],
      ['Edit', { file_path: '.env.local' }],
      ['Grep', { pattern: 'KEY', path: '/etc' }],
      ['Grep', { pattern: 'KEY', glob: '**/.env' }],
      ['Glob', { pattern: '../**/*' }],
      ['Glob', { pattern: '/etc/*' }],
      ['Bash', { command: 'cat .env' }],
      ['Bash', { command: 'cat config/server.key' }],
      ['Bash', { command: ' env' }],
      ['Bash', { command: 'ls && printenv' }],
      ['Bash', { command: 'git push origin main' }],
      ['Bash', { command: 'git -C . push' }],
      ['Bash', { command: 'npm test; /usr/bin/git push' }],
      ['Bash', { command: 'gh pr merge 1' }],
    ];
    for (const [name, input] of denied) {
      assert.equal(isDeniedToolCall(name, input, work), true, `${name} ${JSON.stringify(input)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: 평소 작업은 막지 않는다', () => {
  const { dir, work } = makeWorktree();
  try {
    const allowed: Array<[string, unknown]> = [
      ['Read', { file_path: path.join(work, 'src', 'new.ts') }],
      ['Write', { file_path: 'src/new.ts' }],
      ['Grep', { pattern: '/etc/.env' }],
      ['Glob', { pattern: '**/*.ts' }],
      ['Bash', { command: 'git commit -m "add push notifications"' }],
      ['Bash', { command: 'git status && npm test' }],
      ['Bash', { command: 'node -e "console.log(item.key)"' }],
      ['Bash', { command: 'grep -rn environment src' }],
      ['submit_plan', { summary: 'x' }],
    ];
    for (const [name, input] of allowed) {
      assert.equal(isDeniedToolCall(name, input, work), false, `${name} ${JSON.stringify(input)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: PreToolUse 훅이 거부를 전달하고 실패하면 막는다', async () => {
  const hooks = buildGuardHooks(buildSdkToolGuard('/tmp').canUseTool);
  const matcher = hooks.PreToolUse?.[0];
  assert.ok(matcher);
  assert.equal(matcher.matcher, undefined);
  assert.equal(matcher.onFailure, 'block');
  const hook = matcher.hooks[0];
  assert.ok(hook);
  const call = async (tool_name: string, tool_input: unknown): Promise<Record<string, unknown>> =>
    (await hook(
      { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: '/tmp' },
      't',
      { signal: new AbortController().signal },
    )) as Record<string, unknown>;
  const denied = (await call('Bash', { command: 'git push' }))['hookSpecificOutput'] as Record<string, unknown>;
  assert.equal(denied['permissionDecision'], 'deny');
  assert.deepEqual(await call('Bash', { command: 'ls' }), {});
});

test('sandbox: worktree의 공용 git 폴더만 추가로 쓰고 hooks와 config는 막는다', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sandbox-test-')));
  try {
    const repo = path.join(dir, 'repo');
    const work = path.join(dir, 'work');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', work, '-b', 'w']);
    const common = path.join(repo, '.git');
    assert.equal(gitCommonDir(work), common);
    fs.writeFileSync(path.join(work, '.env'), 'A=1\n');
    fs.writeFileSync(path.join(work, '.env.example'), 'A=\n');
    execFileSync('git', ['-C', work, 'add', '.env.example']);
    const sandbox = buildSessionSandbox(work, { HOME: '/home/x', FACTORY_DB_PATH: '/data/factory.db' });
    assert.equal(sandbox.enabled, true);
    assert.equal(sandbox.failIfUnavailable, true);
    assert.equal(sandbox.allowUnsandboxedCommands, false);
    assert.deepEqual(sandbox.filesystem?.allowWrite, [common]);
    assert.deepEqual(sandbox.filesystem?.denyWrite, [path.join(common, 'hooks'), path.join(common, 'config')]);
    assert.ok(sandbox.filesystem?.denyRead?.includes('/data/operator-token'));
    assert.ok(sandbox.filesystem?.denyRead?.includes('/home/x/.ssh'));
    assert.ok(sandbox.filesystem?.denyRead?.includes(path.join(work, '.env')));
    assert.equal(sandbox.filesystem?.denyRead?.includes(path.join(work, '.env.example')), false);
    assert.equal(sandbox.network?.allowedDomains?.some((domain) => domain.includes('github')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('env: 세션과 검증 명령에 운영 토큰을 넘기지 않는다', () => {
  const env = { PATH: '/bin', HOME: '/h', FACTORY_OPERATOR_TOKEN: 'a', GITHUB_TOKEN: 'b', GH_TOKEN: 'c', ANTHROPIC_API_KEY: 'd' };
  assert.deepEqual(sessionEnv(env), { PATH: '/bin', HOME: '/h', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  assert.deepEqual(scrubbedVerifyEnv(env), { PATH: '/bin', HOME: '/h' });
});
