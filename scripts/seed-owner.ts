import { execFileSync } from 'node:child_process';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, resolveDbPath } from '../app/daemon/main.ts';
import {
  ensureOwnerSetup,
  parseClaudeAuthStatus,
  repoNameFromRemoteUrl,
  type OwnerAccountInfo,
} from '../app/daemon/bootstrap.ts';

function accountFromClaudeCli(): OwnerAccountInfo | null {
  try {
    const out = execFileSync('claude', ['auth', 'status'], { encoding: 'utf-8' });
    return parseClaudeAuthStatus(out);
  } catch {
    return null;
  }
}

function accountFromEnv(): OwnerAccountInfo | null {
  const email = process.env['FACTORY_ACCOUNT_EMAIL'];
  if (!email) return null;
  return {
    email,
    orgName: process.env['FACTORY_ACCOUNT_ORG'] ?? null,
    orgId: null,
    subscriptionType: null,
  };
}

function repoNameFromGit(): string | null {
  try {
    const out = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf-8' });
    return repoNameFromRemoteUrl(out);
  } catch {
    return null;
  }
}

const account = accountFromClaudeCli() ?? accountFromEnv();
if (!account) {
  console.error(
    'Could not read the Claude account. Log in with: claude auth login, then run this again.',
  );
  process.exit(1);
}

const db = openDatabase(resolveDbPath(process.env));
try {
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  const repoName = process.env['FACTORY_REPO_NAME'] ?? repoNameFromGit();
  const result = ensureOwnerSetup(db, account, repoName);
  console.log(
    `owner setup done: account=${account.email} account_id=${result.accountId} repo=${repoName ?? 'none'} repo_id=${result.repoId ?? 'none'}`,
  );
} finally {
  db.close();
}
