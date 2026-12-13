import type { DatabaseSync } from 'node:sqlite';
import { ensureFactories } from './expansion.ts';

export interface OwnerAccountInfo {
  email: string;
  orgName: string | null;
  orgId: string | null;
  subscriptionType: string | null;
}

export interface OwnerSetupResult {
  accountId: number;
  repoId: number | null;
}

export function ensureOwnerSetup(
  db: DatabaseSync,
  account: OwnerAccountInfo,
  repoName: string | null,
  defaultBranch = 'main',
): OwnerSetupResult {
  const accountKey = `${account.email}|${account.orgId ?? account.orgName ?? ''}`;
  db.prepare(
    `INSERT INTO claude_accounts (account_key, display_name, email, org_id, org_name, subscription_type, limit_status)
     VALUES (?, ?, ?, ?, ?, ?, 'ok')
     ON CONFLICT(account_key) DO UPDATE SET
       email = excluded.email,
       org_id = excluded.org_id,
       org_name = excluded.org_name,
       subscription_type = excluded.subscription_type`,
  ).run(
    accountKey,
    account.email,
    account.email,
    account.orgId,
    account.orgName,
    account.subscriptionType,
  );
  const row = db
    .prepare(`SELECT id FROM claude_accounts WHERE account_key = ?`)
    .get(accountKey) as { id: number };
  ensureFactories(db, row.id);
  let repoId: number | null = null;
  if (repoName) {
    db.prepare(
      `INSERT INTO repos (name, default_branch, owner_factory_id) VALUES (?, ?, 'f1')
       ON CONFLICT(name) DO NOTHING`,
    ).run(repoName, defaultBranch);
    const repo = db.prepare(`SELECT id FROM repos WHERE name = ?`).get(repoName) as { id: number };
    repoId = repo.id;
  }
  return { accountId: row.id, repoId };
}

export function parseClaudeAuthStatus(text: string): OwnerAccountInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const email = typeof record['email'] === 'string' ? record['email'] : null;
  if (!email) return null;
  return {
    email,
    orgName: typeof record['orgName'] === 'string' ? record['orgName'] : null,
    orgId: typeof record['orgId'] === 'string' ? record['orgId'] : null,
    subscriptionType:
      typeof record['subscriptionType'] === 'string' ? record['subscriptionType'] : null,
  };
}

export function repoNameFromRemoteUrl(url: string): string | null {
  const trimmed = url.trim().replace(/\.git$/, '');
  const match = trimmed.match(/[:/]([^/:]+\/[^/]+)$/);
  return match ? match[1] : null;
}
