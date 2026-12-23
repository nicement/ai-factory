import test from 'node:test';
import assert from 'node:assert/strict';
import { cliEnv, createCliHandle } from '../app/daemon/providers/cli.ts';
import { drainQuery } from '../app/daemon/sessions.ts';

const parse = (line: string): unknown | null => (line.trim() ? JSON.parse(line) : null);

function run(bin: string, code: string) {
  return drainQuery(createCliHandle({ bin, args: ['-e', code], cwd: process.cwd(), parse }));
}

test('CLI provider: 실행 파일이 없으면 데몬을 죽이지 않고 오류로 돌려준다', async () => {
  const outcome = await run('factory-missing-cli', '');
  assert.match(String(outcome.error), /factory-missing-cli failed to start/);
});

test('CLI provider: 실패 종료는 오류이고 stderr의 비밀은 가린다', async () => {
  const outcome = await run(process.execPath, `console.error('boom ghp_' + 'a'.repeat(36)); process.exit(3)`);
  assert.match(String(outcome.error), /exited with 3: boom/);
  assert.doesNotMatch(String(outcome.error), /ghp_/);
});

test('CLI provider: 정상 종료는 메시지를 순서대로 돌려준다', async () => {
  const outcome = await run(process.execPath, `console.log('{"type":"a"}'); process.stdout.write('{"type":"나"}')`);
  assert.equal(outcome.error, undefined);
  assert.deepEqual(outcome.messages, [{ type: 'a' }, { type: '나' }]);
});

test('CLI provider: 운영 토큰을 넘기지 않는다', () => {
  assert.deepEqual(cliEnv({ PATH: '/bin', OPENAI_API_KEY: 'k', FACTORY_OPERATOR_TOKEN: 'a', GH_TOKEN: 'b' }), {
    PATH: '/bin',
    OPENAI_API_KEY: 'k',
  });
});
