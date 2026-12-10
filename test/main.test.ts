import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSchemaVersion, ensureUserEnv, resolveDbPath } from '../app/daemon/main.ts';
import { openDatabase, applyMigration } from '../app/shared/db.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

const MIGRATION2 = fs.readFileSync(
  new URL('../app/shared/schema/migrations/002_init.sql', import.meta.url),
  'utf-8',
);

test('스키마 버전이 맞으면 ok, 다르면 시작 거부 판정', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-main-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 0 });
    applyMigration(db, 1, MIGRATION);
    assert.deepEqual(checkSchemaVersion(db), { ok: false, version: 1 });
    applyMigration(db, 2, MIGRATION2);
    assert.deepEqual(checkSchemaVersion(db), { ok: true, version: 2 });
    assert.deepEqual(checkSchemaVersion(db, 1), { ok: false, version: 2 });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('USER가 없으면 os.userInfo().username으로 채운다', () => {
  const filled = ensureUserEnv({ PATH: '/usr/bin' });
  assert.equal(filled['USER'], os.userInfo().username);
  const kept = ensureUserEnv({ USER: 'factory' });
  assert.equal(kept['USER'], 'factory');
});

test('DB 경로는 FACTORY_DB_PATH 환경변수로 받는다', () => {
  assert.equal(resolveDbPath({}, { FACTORY_DB_PATH: '/tmp/x.db' }), '/tmp/x.db');
  assert.equal(resolveDbPath({ dbPath: '/tmp/y.db' }, {}), '/tmp/y.db');
  assert.equal(resolveDbPath({}, {}), 'data/factory.db');
});
