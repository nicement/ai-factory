import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, applyMigration } from '../app/shared/db.ts';
import {
  backupDatabase,
  pruneBackups,
  buildRsyncCommand,
  buildTranscriptBackupPlan,
  BACKUP_EXCLUSIONS,
  BACKUP_KEEP_DAYS,
} from '../app/daemon/backup.ts';
import { launchdPlist, loadOAuthTokenFile, validateBranch } from '../app/daemon/launchd.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

test('백업: VACUUM INTO로 날짜 파일을 만들고 14일이 지난 파일만 지운다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-backup-test-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyMigration(db, 1, MIGRATION);
    const backupsDir = path.join(dir, 'backups');
    const made = backupDatabase(db, backupsDir, new Date('2026-12-10T03:00:00Z'));
    assert.equal(made.ok, true);
    assert.equal(path.basename(made.path), 'factory-20261210.db');
    assert.ok(fs.existsSync(made.path));
    const restored = openDatabase(made.path);
    try {
      const version = restored
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      assert.equal(version.v, 1);
    } finally {
      restored.close();
    }
    db.close();
    const oldFile = path.join(backupsDir, 'factory-20261101.db');
    fs.writeFileSync(oldFile, 'old');
    fs.utimesSync(oldFile, new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:00:00Z'));
    const recentFile = path.join(backupsDir, 'factory-20261209.db');
    fs.writeFileSync(recentFile, 'recent');
    const nowMs = Date.parse('2026-12-10T03:00:00Z');
    const deleted = pruneBackups(backupsDir, BACKUP_KEEP_DAYS, nowMs);
    assert.deepEqual(deleted, ['factory-20261101.db']);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(recentFile), true);
    assert.equal(fs.existsSync(made.path), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('원문 백업: rsync 증분 명령이고 ~/.claude는 제외한다', () => {
  assert.deepEqual(buildRsyncCommand('data/transcripts', '/Volumes/backup/transcripts'), [
    'rsync',
    '-a',
    'data/transcripts/',
    '/Volumes/backup/transcripts/',
  ]);
  const plan = buildTranscriptBackupPlan('data/transcripts', '/Volumes/backup/transcripts');
  assert.equal(plan.command[0], 'rsync');
  assert.ok(BACKUP_EXCLUSIONS.includes('.claude/projects'));
  assert.ok(BACKUP_EXCLUSIONS.includes('.claude/.credentials.json'));
  assert.ok(plan.exclusions.includes('.claude/.credentials.json'));
});

test('launchd: 분기마다 plist 종류와 인증 방식이 다르다', () => {
  const base = { appPath: '/Users/Shared/factory', dbPath: '/Users/Shared/factory/data/factory.db' };
  const a = launchdPlist('A', base);
  assert.equal(a.kind, 'LaunchDaemon');
  assert.equal(a.plistPath, '/Library/LaunchDaemons/com.factory.daemon.plist');
  assert.ok(a.plist.includes('<string>factory</string>'));
  assert.ok(a.plist.includes('main.ts'));
  assert.ok(!a.plist.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  const d = launchdPlist('D', base);
  assert.equal(d.kind, 'LaunchAgent');
  assert.ok(d.plistPath.includes('Library/LaunchAgents'));
  assert.ok(!d.plist.includes('<key>UserName</key>'));
  assert.ok(d.notes.some((n) => n.includes('auto-login')));
  assert.throws(() => launchdPlist('Z', base), /unknown launchd branch/);
  assert.throws(() => launchdPlist('C', base), /oauthTokenFile/);
  const c = launchdPlist('C', { ...base, oauthTokenFile: '/Users/Shared/factory/token' });
  assert.ok(c.plist.includes('CLAUDE_CODE_OAUTH_TOKEN_FILE'));
  assert.ok(c.notes.some((n) => n.includes('0600')));
  assert.equal(validateBranch("A'"), "A'");
});

test('launchd C: 토큰 파일은 0600이 아니면 읽지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-token-test-'));
  try {
    const good = path.join(dir, 'token-good');
    fs.writeFileSync(good, 'sk-ant-oat01-secret\n');
    fs.chmodSync(good, 0o600);
    assert.equal(loadOAuthTokenFile(good), 'sk-ant-oat01-secret');
    const bad = path.join(dir, 'token-bad');
    fs.writeFileSync(bad, 'sk-ant-oat01-secret');
    fs.chmodSync(bad, 0o644);
    assert.throws(() => loadOAuthTokenFile(bad), /mode 0600/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
