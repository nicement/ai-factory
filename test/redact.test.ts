import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, collectKnownSecrets } from '../app/daemon/redact.ts';

test('Anthropic 키와 GitHub 토큰을 가린다', () => {
  const r = redact('key=sk-ant-api03-abcdefghij1234567890 and token ghp_abcdefghijklmnopqrstuvwxyz123456');
  assert.equal(r.text.includes('sk-ant-'), false);
  assert.equal(r.text.includes('ghp_'), false);
  assert.equal(r.text.includes('«REDACTED:anthropic_key»'), true);
  assert.equal(r.text.includes('«REDACTED:github_token»'), true);
  assert.ok(r.redactions >= 2);
});

test('Authorization 헤더와 URL 안의 계정 정보를 가린다', () => {
  const r = redact('Authorization: Bearer abcdef123456\nfetch https://user:pass1234@example.com/api');
  assert.equal(r.text.includes('Bearer abcdef'), false);
  assert.equal(r.text.includes('user:pass1234@'), false);
  assert.equal(r.kinds.includes('authorization'), true);
  assert.equal(r.kinds.includes('url_credentials'), true);
});

test('password= 형태를 가린다', () => {
  const r = redact('config password=secret123456');
  assert.equal(r.text.includes('secret123456'), false);
  assert.equal(r.text.includes('«REDACTED:secret»'), true);
});

test('알려진 비밀 값(환경변수)은 이름으로 가린다', () => {
  const known = collectKnownSecrets({ MY_API_TOKEN: 'tok-abcdef-123456', PATH: '/usr/bin', SHORT_KEY: 'abc' });
  assert.equal(known.length, 1);
  const r = redact('using tok-abcdef-123456 here', known);
  assert.equal(r.text.includes('tok-abcdef-123456'), false);
  assert.equal(r.text.includes('«REDACTED:env:MY_API_TOKEN»'), true);
});

test('.env 형식 줄이 5줄 이상 연달아 나오면 블록 전체를 가린다', () => {
  const env = ['AAA=1', 'BBB=2', 'CCC=3', 'DDD=4', 'EEE=5'].join('\n');
  const r = redact(`start\n${env}\nend`);
  assert.equal(r.text.includes('AAA=1'), false);
  assert.equal(r.kinds.includes('env_file'), true);
});

test('일반 코드, 해시, UUID는 가리지 않는다', () => {
  const src = 'const id = "550e8400-e29b-41d4-a716-446655440000"; // sha256: abcdef0123456789';
  const r = redact(src);
  assert.equal(r.text, src);
  assert.equal(r.redactions, 0);
});
