export interface AccountInfo {

  email?: string | null;

  organization?: string | null;

  subscriptionType?: string | null;

  tokenSource?: string | null;
}

export function accountKey(email: string, orgId: string): string {
  return `${email.toLowerCase()}|${orgId}`;
}

export function verifyAccountInfo(
  info: AccountInfo,
  expected: { email: string; orgName: string },
): { ok: boolean; reason: string } {
  if (!info.email) {
    return { ok: false, reason: 'not_logged_in' };
  }
  if (info.email.toLowerCase() !== expected.email.toLowerCase()) {
    return { ok: false, reason: 'account_mismatch' };
  }
  if ((info.organization ?? '') !== expected.orgName) {
    return { ok: false, reason: 'account_mismatch' };
  }
  return { ok: true, reason: 'ok' };
}
