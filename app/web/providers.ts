import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ProviderStatus {
  id: string;
  label: string;
  installed: boolean;
  logged_in: boolean | null;
  version: string | null;
  install_command: string;
  login_command: string;
}

const PROVIDERS = [
  { id: 'claude', label: 'Claude', bin: 'claude', install: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude', authArgs: ['auth', 'status'] },
  { id: 'codex', label: 'Codex', bin: 'codex', install: 'npm install -g @openai/codex', login: 'codex login', authArgs: ['login', 'status'] },
  { id: 'gemini', label: 'Gemini', bin: 'gemini', install: 'npm install -g @google/gemini-cli', login: 'gemini', authArgs: null },
  { id: 'antigravity', label: 'Antigravity', bin: 'agy', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', login: 'agy', authArgs: null },
];

let cache: { at: number; value: ProviderStatus[] } = { at: 0, value: [] };

export function providerStatuses(): ProviderStatus[] {
  if (Date.now() - cache.at < 60000 && cache.value.length) return cache.value;
  const value = PROVIDERS.map((p) => {
    let version: string | null = null;
    try {
      version = execFileSync(p.bin, ['--version'], { encoding: 'utf-8', timeout: 5000 }).trim().split('\n')[0] ?? null;
    } catch {
      version = null;
    }
    let loggedIn: boolean | null = null;
    if (version !== null && p.id === 'gemini') {
      loggedIn = Boolean(process.env['GEMINI_API_KEY'] || process.env['GOOGLE_API_KEY'])
        || fs.existsSync(path.join(os.homedir(), '.gemini', 'oauth_creds.json'));
    }
    if (version !== null && p.authArgs) {
      try {
        const out = execFileSync(p.bin, p.authArgs, { encoding: 'utf-8', timeout: 5000 });
        loggedIn = !/not logged|logged out|no account/i.test(out);
      } catch {
        loggedIn = false;
      }
    }
    return {
      id: p.id,
      label: p.label,
      installed: version !== null,
      logged_in: loggedIn,
      version,
      install_command: p.install,
      login_command: p.login,
    };
  });
  cache = { at: Date.now(), value };
  return value;
}
