import { execFileSync } from 'node:child_process';

export interface ProviderStatus {
  id: string;
  label: string;
  installed: boolean;
  version: string | null;
  install_command: string;
  login_command: string;
}

const PROVIDERS = [
  { id: 'claude', label: 'Claude', bin: 'claude', install: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude' },
  { id: 'codex', label: 'Codex', bin: 'codex', install: 'npm install -g @openai/codex', login: 'codex login' },
  { id: 'gemini', label: 'Gemini', bin: 'gemini', install: 'npm install -g @google/gemini-cli', login: 'gemini' },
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
    return {
      id: p.id,
      label: p.label,
      installed: version !== null,
      version,
      install_command: p.install,
      login_command: p.login,
    };
  });
  cache = { at: Date.now(), value };
  return value;
}
