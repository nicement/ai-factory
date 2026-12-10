import fs from 'node:fs';

export const LAUNCHD_BRANCHES: readonly string[] = ['A', "A'", 'B', 'C', 'D'];

export type LaunchdBranch = 'A' | "A'" | 'B' | 'C' | 'D';

export function validateBranch(branch: string): LaunchdBranch {
  if ((LAUNCHD_BRANCHES as readonly string[]).includes(branch)) return branch as LaunchdBranch;
  throw new Error(`unknown launchd branch: ${branch}`);
}

export interface LaunchdOptions {
  label?: string;
  user?: string;
  appPath: string;
  dbPath: string;
  nodePath?: string;
  oauthTokenFile?: string;
}

export interface LaunchdPlist {
  branch: LaunchdBranch;
  kind: 'LaunchDaemon' | 'LaunchAgent';
  plistPath: string;
  plist: string;
  notes: string[];
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function plistXml(opts: {
  label: string;
  user?: string;
  programArguments: string[];
  environment: Record<string, string>;
  workingDirectory: string;
}): string {
  const args = opts.programArguments.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
  const env = Object.entries(opts.environment)
    .map(([key, value]) => `      <key>${escapeXml(key)}</key>\n      <string>${escapeXml(value)}</string>`)
    .join('\n');
  const userBlock = opts.user
    ? `  <key>UserName</key>\n  <string>${escapeXml(opts.user)}</string>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${escapeXml(opts.label)}</string>\n${userBlock}  <key>ProgramArguments</key>\n  <array>\n${args}\n  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n${env}\n  </dict>\n  <key>WorkingDirectory</key>\n  <string>${escapeXml(opts.workingDirectory)}</string>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n</dict>\n</plist>\n`;
}

export function launchdPlist(branch: string, opts: LaunchdOptions): LaunchdPlist {
  const resolved = validateBranch(branch);
  const label = opts.label ?? 'com.factory.daemon';
  const user = opts.user ?? 'factory';
  const nodePath = opts.nodePath ?? '/usr/local/bin/node';
  const environment: Record<string, string> = {
    USER: user,
    FACTORY_DB_PATH: opts.dbPath,
  };
  const notes: string[] = [];
  if (resolved === 'C') {
    if (!opts.oauthTokenFile) {
      throw new Error('branch C requires oauthTokenFile');
    }
    environment['CLAUDE_CODE_OAUTH_TOKEN_FILE'] = opts.oauthTokenFile;
    notes.push('owner writes the token file with mode 0600, owned by the factory user; the daemon only reads it');
    notes.push('token value goes into the known-secrets redaction set');
  }
  if (resolved === 'B') {
    notes.push('credentials file is excluded from backup and denied to sessions');
    notes.push('show a warning before credential_expires_at');
  }
  if (resolved === 'D') {
    return {
      branch: resolved,
      kind: 'LaunchAgent',
      plistPath: `~${user}/Library/LaunchAgents/${label}.plist`,
      plist: plistXml({
        label,
        programArguments: [nodePath, `${opts.appPath}/app/daemon/main.ts`],
        environment,
        workingDirectory: opts.appPath,
      }),
      notes: [...notes, 'requires factory user auto-login with a locked screen'],
    };
  }
  return {
    branch: resolved,
    kind: 'LaunchDaemon',
    plistPath: `/Library/LaunchDaemons/${label}.plist`,
    plist: plistXml({
      label,
      user,
      programArguments: [nodePath, `${opts.appPath}/app/daemon/main.ts`],
      environment,
      workingDirectory: opts.appPath,
    }),
    notes,
  };
}

export function loadOAuthTokenFile(tokenFile: string): string {
  const stat = fs.statSync(tokenFile);
  if ((stat.mode & 0o777) !== 0o600) {
    throw new Error('oauth token file must be mode 0600');
  }
  return fs.readFileSync(tokenFile, 'utf-8').trim();
}
