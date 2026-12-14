import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/main.ts';
import {
  ensureOwnerSetup,
  parseClaudeAuthStatus,
  repoNameFromRemoteUrl,
} from '../app/daemon/bootstrap.ts';

test('owner setup registers account, factory and repo on a fresh DB, idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-bootstrap-test-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    const account = {
      email: 'owner@example.com',
      orgName: 'Owner Org',
      orgId: 'org-1',
      subscriptionType: 'max',
    };
    const first = ensureOwnerSetup(db, account, 'nicement/ai-factory');
    const second = ensureOwnerSetup(db, account, 'nicement/ai-factory');
    assert.equal(first.accountId, second.accountId);
    assert.equal(first.repoId, second.repoId);
    const factory = db
      .prepare(`SELECT expected_account_id FROM factories WHERE id = 'f1'`)
      .get() as { expected_account_id: number };
    assert.equal(factory.expected_account_id, first.accountId);
    const accounts = db.prepare(`SELECT COUNT(*) AS n FROM claude_accounts`).get() as { n: number };
    assert.equal(accounts.n, 1);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claude auth status JSON and git remote URL are parsed', () => {
  const info = parseClaudeAuthStatus(
    JSON.stringify({
      loggedIn: true,
      email: 'owner@example.com',
      orgId: 'org-1',
      orgName: 'Owner Org',
      subscriptionType: 'max',
    }),
  );
  assert.equal(info?.email, 'owner@example.com');
  assert.equal(info?.orgName, 'Owner Org');
  assert.equal(parseClaudeAuthStatus('not json'), null);
  assert.equal(parseClaudeAuthStatus('{"loggedIn":false}'), null);
  assert.equal(repoNameFromRemoteUrl('https://github.com/nicement/ai-factory.git'), 'nicement/ai-factory');
  assert.equal(repoNameFromRemoteUrl('git@github.com:nicement/ai-factory.git'), 'nicement/ai-factory');
  assert.equal(repoNameFromRemoteUrl(''), null);
});

test('production loop deps carry the account id from the DB', async () => {
  const { buildProductionLoopDeps } = await import('../app/daemon/sdk.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-bootstrap-test-'));
  try {
    const db = openDatabase(path.join(dir, 'test.db'));
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    const setup = ensureOwnerSetup(
      db,
      { email: 'owner@example.com', orgName: 'Owner Org', orgId: 'org-1', subscriptionType: 'max' },
      'nicement/ai-factory',
    );
    const deps = buildProductionLoopDeps(db, {});
    assert.ok(deps);
    assert.equal(deps.expectedAccount.claudeAccountId, setup.accountId);
    assert.equal(deps.expectedAccount.email, 'owner@example.com');
    assert.equal(typeof deps.viewPr, 'function');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
