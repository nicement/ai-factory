import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import {
  backupDatabase,
  pruneBackups,
  buildRsyncCommand,
  BACKUP_EXCLUSIONS,
  BACKUP_KEEP_DAYS,
} from '../app/daemon/backup.ts';
import { launchdPlist, loadOAuthTokenFile, validateBranch, escapeXml } from '../app/daemon/launchd.ts';
import { purgeTranscripts, attachmentPath } from '../app/daemon/ops.ts';
import { readArchivedRun } from '../app/daemon/archive.ts';
import { insertRun } from '../app/daemon/sessions.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/core.ts';

const MIGRATION = fs.readFileSync(
  new URL('../app/shared/schema/migrations/001_init.sql', import.meta.url),
  'utf-8',
);

test('백업: VACUUM INTO로 날짜 파일을 만들고 14일이 지난 파일만 지운다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-backup-test-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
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
      assert.equal(version.v, LATEST_SCHEMA_VERSION);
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

test('transcript backup: rsync command carries the exclusions as --exclude flags', () => {
  assert.deepEqual(buildRsyncCommand('data/transcripts', '/Volumes/backup/transcripts'), [
    'rsync',
    '-a',
    '--exclude',
    '.claude/projects',
    '--exclude',
    '.claude/.credentials.json',
    '--exclude',
    '/private/tmp/claude-*',
    'data/transcripts/',
    '/Volumes/backup/transcripts/',
  ]);
  assert.ok(BACKUP_EXCLUSIONS.includes('.claude/projects'));
  assert.ok(BACKUP_EXCLUSIONS.includes('.claude/.credentials.json'));
  assert.ok(BACKUP_EXCLUSIONS.includes('/private/tmp/claude-*'));
  assert.equal(BACKUP_EXCLUSIONS.includes('claude-tmp'), false);
  const argv = buildRsyncCommand('data/transcripts', '/Volumes/backup/transcripts');
  assert.ok(argv.includes('--exclude'));
  assert.ok(argv.includes('.claude/.credentials.json'));
  assert.ok(argv.includes('/private/tmp/claude-*'));
});

test('backup dir and DB file are created with 0700/0600 permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-perm-test-'));
  try {
    const dbPath = path.join(dir, 'test.db');
    const db = openDatabase(dbPath);
    try {
      applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
      assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
      const backupsDir = path.join(dir, 'backups');
      backupDatabase(db, backupsDir, new Date('2026-12-10T03:00:00Z'));
      assert.equal(fs.statSync(backupsDir).mode & 0o777, 0o700);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('path escape: a DB transcript_path outside the dir is neither read nor deleted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-escape-test-'));
  const transcriptsDir = path.join(dir, 'transcripts');
  fs.mkdirSync(transcriptsDir, { recursive: true });
  const outside = path.join(dir, 'secret.txt');
  fs.writeFileSync(outside, 'do not touch');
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
    db.prepare(
      `UPDATE runs SET transcript_state = 'archived', transcript_path = '../secret.txt', archived_at = '2020-01-01 00:00:00' WHERE id = ?`,
    ).run(runId);
    assert.deepEqual(readArchivedRun(db, runId, transcriptsDir), { ok: false, reason: 'path_escape' });
    const purged = purgeTranscripts(db, transcriptsDir, '2026-01-01 00:00:00');
    assert.equal(purged.filesDeleted, 0);
    assert.equal(fs.existsSync(outside), true);
    assert.equal(fs.readFileSync(outside, 'utf-8'), 'do not touch');
    assert.throws(() => attachmentPath(dir, 1, '../../secret.txt'), /not safe/);
    assert.equal(attachmentPath(dir, 1, 'notes.txt'), path.join(dir, '1', 'notes.txt'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('launchd: XML special characters in plist values are escaped', () => {
  const base = { appPath: '/Users/Shared/factory', dbPath: '/Users/Shared/factory/data/factory.db' };
  assert.equal(escapeXml('a & b <c> "d"'), 'a &amp; b &lt;c&gt; &quot;d&quot;');
  const result = launchdPlist('A', { ...base, label: 'a & b <c>' });
  assert.ok(result.plist.includes('a &amp; b &lt;c&gt;'));
  assert.equal(result.plist.includes('a & b <c>'), false);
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
