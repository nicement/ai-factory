export const REDACTION_RULES_VERSION = 3;

export const DENIED_READ_PATTERNS: readonly string[] = [
  'Read(**/.env*)',
  'Read(**/*.pem)',
  'Read(**/*.key)',
  'Read(**/id_rsa*)',
  'Read(**/credentials*)',
  'Read(**/.credentials.json)',
  'Read(**/secrets/**)',
  'Read(/Users/Shared/factory/**)',
  'Bash(printenv:*)',
  'Bash(env:*)',
];

export interface RedactResult {
  text: string;
  redactions: number;
  kinds: string[];
}

const PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp; replacement: string }> = [
  {
    kind: 'authorization',
    pattern: /Authorization:\s*(Bearer|Basic|token)\s+\S+/gi,
    replacement: 'Authorization: «REDACTED:authorization»',
  },
  {
    kind: 'anthropic_key',
    pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g,
    replacement: '«REDACTED:anthropic_key»',
  },
  {
    kind: 'github_token',
    pattern: /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})/g,
    replacement: '«REDACTED:github_token»',
  },
  {
    kind: 'openai_project_key',
    pattern: /sk-proj-[A-Za-z0-9_-]{20,}/g,
    replacement: '«REDACTED:openai_project_key»',
  },
  {
    kind: 'stripe_key',
    pattern: /sk_(?:live|test)_[A-Za-z0-9]{16,}/g,
    replacement: '«REDACTED:stripe_key»',
  },
  {
    kind: 'npm_token',
    pattern: /npm_[A-Za-z0-9]{20,}/g,
    replacement: '«REDACTED:npm_token»',
  },
  {
    kind: 'github_classic_token',
    pattern: /\b(?:github[_-]?token|gh[_-]?token|token)\s*[:=]\s*["']?[0-9a-f]{40}\b/gi,
    replacement: '$1=«REDACTED:github_classic_token»',
  },
  {
    kind: 'json_secret',
    pattern: /"((?:api[_-]?key|access[_-]?token|client[_-]?secret|password|passwd|secret|token|auth[_-]?token))"\s*:\s*"[^"]*"/gi,
    replacement: '"$1": "«REDACTED:json_secret»"',
  },
  {
    kind: 'aws_key',
    pattern: /AKIA[0-9A-Z]{16}/g,
    replacement: '«REDACTED:aws_key»',
  },
  {
    kind: 'aws_secret',
    pattern: /aws_secret_access_key\s*[=:]\s*\S+/gi,
    replacement: 'aws_secret_access_key=«REDACTED:aws_secret»',
  },
  {
    kind: 'slack_token',
    pattern: /xox[abposr]-[A-Za-z0-9-]+/g,
    replacement: '«REDACTED:slack_token»',
  },
  {
    kind: 'jwt',
    pattern: /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g,
    replacement: '«REDACTED:jwt»',
  },
  {
    kind: 'private_key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '«REDACTED:private_key»',
  },
  {
    kind: 'url_credentials',
    pattern: /:\/\/[^/\s:@]+:[^@\s]+@/g,
    replacement: '://«REDACTED:url_credentials»@',
  },
  {
    kind: 'password_assignment',
    pattern: /\b(password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"']{6,}/gi,
    replacement: '$1=«REDACTED:secret»',
  },
];

const KNOWN_SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|DATABASE_URL|DSN/;

export function collectKnownSecrets(env: Record<string, string | undefined>): Array<{
  name: string;
  value: string;
}> {
  const out: Array<{ name: string; value: string }> = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8) continue;
    if (KNOWN_SECRET_NAME.test(name)) out.push({ name, value });
  }
  return out;
}

export function redact(
  text: string,
  knownSecrets: ReadonlyArray<{ name: string; value: string }> = [],
): RedactResult {
  let out = text;
  const kinds = new Set<string>();
  let count = 0;

  for (const { name, value } of knownSecrets) {
    if (!out.includes(value)) continue;
    out = out.split(value).join(`«REDACTED:env:${name}»`);
    count += 1;
    kinds.add('known_secret');
  }

  for (const { kind, pattern, replacement } of PATTERNS) {
    const next = out.replace(pattern, replacement);
    if (next !== out) {
      count += 1;
      kinds.add(kind);
      out = next;
    }
  }

  const lines = out.split('\n');
  let runStart = -1;
  for (let i = 0; i <= lines.length; i++) {
    const isEnvLine = i < lines.length && /^[A-Z0-9_]{3,}=.+$/.test(lines[i]);
    if (isEnvLine && runStart === -1) runStart = i;
    if (!isEnvLine && runStart !== -1) {
      if (i - runStart >= 2) {
        for (let j = runStart; j < i; j++) lines[j] = '«REDACTED:env_file»';
        count += 1;
        kinds.add('env_file');
      }
      runStart = -1;
    }
  }
  out = lines.join('\n');

  return { text: out, redactions: count, kinds: [...kinds] };
}
