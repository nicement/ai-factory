import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, applyMigration, getSchemaVersion } from '../app/shared/db.ts';

const SQL = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

function tempDb(): { db: ReturnType<typeof openDatabase>; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-mig-test-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  return { db, dir };
}

test('001 마이그레이션이 파일 DB에 적용되고 테이블 20개·뷰 2개가 생긴다', () => {
  const { db, dir } = tempDb();
  try {
    assert.equal(getSchemaVersion(db), 0);
    applyMigration(db, 1, SQL);
    assert.equal(getSchemaVersion(db), 1);
    assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
    const tables = db
      .prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table'")
      .get() as { c: number };
    assert.equal(tables.c, 20);
    const views = db
      .prepare("SELECT name FROM sqlite_master WHERE type='view' ORDER BY name")
      .all() as Array<{ name: string }>;
    assert.deepEqual(
      views.map((v) => v.name),
      ['v_account_usage', 'v_goal_cost'],
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claude_accounts에 org_name 컬럼이 정확히 하나만 있다', () => {
  const { db, dir } = tempDb();
  try {
    applyMigration(db, 1, SQL);
    const cols = db.prepare('PRAGMA table_info(claude_accounts)').all() as Array<{
      name: string;
    }>;
    assert.equal(
      cols.filter((c) => c.name === 'org_name').length,
      1,
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('마이그레이션은 한 번만 적용한다. 두 번째 적용은 실패하고 버전은 1로 남는다', () => {
  const { db, dir } = tempDb();
  try {
    applyMigration(db, 1, SQL);
    assert.throws(() => applyMigration(db, 1, SQL), /already exists/);
    assert.equal(getSchemaVersion(db), 1);

    const tables = db
      .prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table'")
      .get() as { c: number };
    assert.equal(tables.c, 20);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('003 마이그레이션이 v2 DB에 적용되고 operators에 salt·설정 시각 컬럼이 생긴다', () => {
  const SQL2 = fs.readFileSync(
    new URL('../app/shared/schema/migrations/002_init.sql', import.meta.url),
    'utf-8',
  );
  const SQL3 = fs.readFileSync(
    new URL('../app/shared/schema/migrations/003_init.sql', import.meta.url),
    'utf-8',
  );
  const { db, dir } = tempDb();
  try {
    applyMigration(db, 1, SQL);
    applyMigration(db, 2, SQL2);
    assert.equal(getSchemaVersion(db), 2);
    applyMigration(db, 3, SQL3);
    assert.equal(getSchemaVersion(db), 3);
    const cols = db.prepare('PRAGMA table_info(operators)').all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    assert.ok(names.includes('token_salt'));
    assert.ok(names.includes('token_set_at'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
