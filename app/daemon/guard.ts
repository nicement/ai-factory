import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool } from './sessions.ts';

type SandboxOptions = NonNullable<Options['sandbox']>;
type HookOptions = NonNullable<Options['hooks']>;

export const SANDBOX_ALLOWED_DOMAINS: readonly string[] = ['registry.npmjs.org'];

const SESSION_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'LANG',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TERM',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
]);

export function sessionEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (SESSION_ENV_KEYS.has(key) || key.startsWith('LC_')) out[key] = value;
  }
  out['ENABLE_CLAUDEAI_MCP_SERVERS'] = 'false';
  return out;
}

export function gitCommonDir(cwd: string): string | null {
  const marker = path.join(cwd, '.git');
  try {
    if (fs.statSync(marker).isDirectory()) return fs.realpathSync(marker);
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(marker, 'utf-8'));
    if (!match) return null;
    const gitDir = path.resolve(cwd, match[1] as string);
    const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf-8').trim();
    return fs.realpathSync(path.resolve(gitDir, common));
  } catch {
    return null;
  }
}

const SECRET_PATHSPECS: readonly string[] = [
  ':(glob)**/.env',
  ':(glob)**/.env.*',
  ':(glob)**/*.pem',
  ':(glob)**/*.key',
  ':(glob)**/id_rsa*',
  ':(glob)**/.credentials.json',
  ':(exclude,glob)**/node_modules/**',
];

export function untrackedSecretFiles(cwd: string): string[] {
  try {
    const output = execFileSync('git', ['-C', cwd, 'ls-files', '--others', '-z', '--', ...SECRET_PATHSPECS], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.split('\0').filter(Boolean).map((file) => path.join(cwd, file));
  } catch {
    return [];
  }
}

export function buildSessionSandbox(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): SandboxOptions {
  const home = env['HOME'] ?? os.homedir();
  const dbPath = path.resolve(env['FACTORY_DB_PATH'] ?? 'data/factory.db');
  const dataDir = path.dirname(dbPath);
  const gitDir = gitCommonDir(cwd);
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    network: {
      allowedDomains: [...SANDBOX_ALLOWED_DOMAINS],
      strictAllowlist: true,
      allowLocalBinding: true,
    },
    filesystem: {
      allowWrite: gitDir ? [gitDir] : [],
      denyWrite: gitDir ? [path.join(gitDir, 'hooks'), path.join(gitDir, 'config')] : [],
      denyRead: [
        path.join(home, '.ssh'),
        path.join(home, '.aws'),
        path.join(home, '.config', 'gh'),
        path.join(home, '.netrc'),
        path.join(home, '.npmrc'),
        path.join(home, '.git-credentials'),
        path.join(home, '.claude', '.credentials.json'),
        dbPath,
        `${dbPath}-wal`,
        `${dbPath}-shm`,
        path.join(dataDir, 'operator-token'),
        path.join(dataDir, 'transcripts'),
        path.join(dataDir, 'backups'),
        path.resolve('backups'),
        ...untrackedSecretFiles(cwd),
      ],
    },
  };
}

export function buildGuardHooks(canUseTool: CanUseTool): HookOptions {
  return {
    PreToolUse: [
      {
        onFailure: 'block',
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreToolUse') return {};
            const decision = await canUseTool(input.tool_name, input.tool_input);
            if (decision.behavior === 'allow') return {};
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: decision.message,
              },
            };
          },
        ],
      },
    ],
  };
}
