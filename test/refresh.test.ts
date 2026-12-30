import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, applyPendingMigrations, getSchemaVersion } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};

function setup(): { dir: string; repo: string; oldHead: string; git: (cwd: string, ...args: string[]) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-refresh-test-'));
  const upstream = path.join(dir, 'upstream');
  const repo = path.join(dir, 'repo');
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(upstream);
  for (const name of ['app', 'scripts', 'package.json', '.gitignore']) {
    fs.cpSync(path.join(ROOT, name), path.join(upstream, name), { recursive: true });
  }
  git(upstream, 'init', '-q', '-b', 'main');
  git(upstream, 'config', 'maintenance.auto', 'false');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'old');
  execFileSync('git', ['clone', '-q', upstream, repo]);
  fs.writeFileSync(path.join(upstream, 'NEW.md'), 'new\n');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'new');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'npm'),
    '#!/bin/sh\necho "npm $* db=$FACTORY_DB_PATH" >> "$NPM_LOG"\ncase "$*" in\n  test) exit "$FAKE_TEST";;\n  "run migrate") [ "$FAKE_MIGRATE" = 0 ] && exec node scripts/migrate.ts; exit 1;;\nesac\n',
    { mode: 0o755 },
  );
  fs.mkdirSync(path.join(repo, 'data'));
  return { dir, repo, oldHead: git(repo, 'rev-parse', 'HEAD'), git };
}

function refresh(t: { dir: string; repo: string }, fakeTest: string, fakeMigrate: string): { status: number | null; log: string; out: string } {
  const logFile = path.join(t.dir, 'npm.log');
  const { FACTORY_DB_PATH: _dbPath, ...env } = GIT_ENV as Record<string, string | undefined>;
  const result = spawnSync('bash', ['scripts/refresh.sh'], {
    cwd: t.repo,
    encoding: 'utf-8',
    env: { ...env, PATH: `${path.join(t.dir, 'bin')}:${process.env['PATH']}`, NPM_LOG: logFile, FAKE_TEST: fakeTest, FAKE_MIGRATE: fakeMigrate },
  });
  return { status: result.status, log: fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf-8') : '', out: result.stdout + result.stderr };
}

test('업데이트: 검증에 실패하면 DB를 건드리지 않고 코드만 되돌린다', () => {
  const t = setup();
  try {
    const db = openDatabase(path.join(t.repo, 'data', 'factory.db'));
    applyPendingMigrations(db, 12);
    const result = refresh(t, '1', '0');
    assert.equal(result.status, 1, result.out);
    assert.equal(t.git(t.repo, 'rev-parse', 'HEAD'), t.oldHead);
    assert.equal(getSchemaVersion(db), 12);
    assert.doesNotMatch(result.log, /migrate/);
    db.close();
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('업데이트: 복사본 마이그레이션이 실패하면 실제 DB는 그대로다', () => {
  const t = setup();
  try {
    const db = openDatabase(path.join(t.repo, 'data', 'factory.db'));
    applyPendingMigrations(db, 12);
    const result = refresh(t, '0', '1');
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /Migration failed on a copy/);
    assert.equal(t.git(t.repo, 'rev-parse', 'HEAD'), t.oldHead);
    assert.equal(getSchemaVersion(db), 12);
    assert.equal(result.log.match(/run migrate/g)?.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(t.repo, 'backups')).filter((name) => name.includes('rehearsal')), []);
    db.close();
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('백업: WAL에만 있는 최근 데이터도 담는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-backup-test-'));
  try {
    const source = path.join(dir, 'factory.db');
    const target = path.join(dir, 'backups', 'copy.db');
    const db = openDatabase(source);
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;');
    db.prepare(`INSERT INTO operators (display_name, login) VALUES ('recent', 'recent')`).run();
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'backup.ts'), target], {
      env: { ...process.env, FACTORY_DB_PATH: source },
      stdio: 'pipe',
    });
    const copy = openDatabase(target);
    assert.ok(copy.prepare(`SELECT id FROM operators WHERE login = 'recent'`).get());
    copy.close();
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
