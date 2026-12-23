import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, collectKnownSecrets } from '../app/daemon/redact.ts';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { insertRun } from '../app/daemon/sessions.ts';
import { storeRunMessage, mergeToolResultFile } from '../app/daemon/run_messages.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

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

test('redacts OpenAI project keys, Stripe keys, and npm tokens', () => {
  const r = redact(
    'key sk-proj-abcdefghij1234567890abcd and stripe sk_live_abcdefghij1234567890 and npm npm_abcdefghij1234567890',
  );
  assert.equal(r.text.includes('sk-proj-'), false);
  assert.equal(r.text.includes('sk_live_'), false);
  assert.equal(r.text.includes('npm_abcdef'), false);
  assert.equal(r.text.includes('«REDACTED:openai_project_key»'), true);
  assert.equal(r.text.includes('«REDACTED:stripe_key»'), true);
  assert.equal(r.text.includes('«REDACTED:npm_token»'), true);
});

test('redacts contextual 40-hex GitHub tokens and JSON secret values', () => {
  const hex40 = 'a'.repeat(40);
  const r = redact(`github_token: ${hex40}\n{"api_key": "secret-value-123", "name": "plain"}`);
  assert.equal(r.text.includes(hex40), false);
  assert.equal(r.text.includes('secret-value-123'), false);
  assert.equal(r.text.includes('"name": "plain"'), true);
  assert.equal(r.kinds.includes('github_classic_token'), true);
  assert.equal(r.kinds.includes('json_secret'), true);
});

test('does not redact a bare 40-hex git SHA without context', () => {
  const sha = 'b'.repeat(40);
  const r = redact(`commit ${sha}`);
  assert.equal(r.text.includes(sha), true);
  assert.equal(r.redactions, 0);
});

test('redacts a block of 2 consecutive env-style lines', () => {
  const env = ['AAA=1', 'BBB=2'].join('\n');
  const r = redact(`start\n${env}\nend`);
  assert.equal(r.text.includes('AAA=1'), false);
  assert.equal(r.kinds.includes('env_file'), true);
});

test('planted env value is redacted in stored messages and tool result files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-redact-a2-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.prepare(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner')`).run();
    db.prepare(`INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'k', 'hk')`).run();
    db.prepare(`INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1)`).run();
    db.prepare(`INSERT INTO repos (id, name) VALUES (1, 'nicement/ai-factory')`).run();
    db.prepare(`INSERT INTO goals (id, repo_id, title, body, created_by) VALUES (1, 1, 't', 'b', 1)`).run();
    const runId = insertRun(db, {
      goalId: 1,
      taskId: null,
      role: 'implement',
      factoryId: 'f1',
      trigger: 'start',
    });
    const known = collectKnownSecrets({ FACTORY_TEST_TOKEN: 'planted-secret-value-123' });
    assert.equal(known.length, 1);
    storeRunMessage(db, runId, 0, { type: 'assistant', body: { text: 'token is planted-secret-value-123' } }, known);
    mergeToolResultFile(db, runId, 1, { toolUseId: 'tool-1', content: 'leaked planted-secret-value-123' }, known);
    const rows = db
      .prepare(`SELECT body FROM run_messages WHERE run_id = ? ORDER BY seq`)
      .all(runId) as Array<{ body: string }>;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.body.includes('planted-secret-value-123'), false);
      assert.equal(row.body.includes('«REDACTED:env:FACTORY_TEST_TOKEN»'), true);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
