import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, resolveDbPath } from '../app/daemon/main.ts';
import {
  MODEL_PROFILE_DEFAULTS,
  MODEL_SETTING_KEY_BY_ROLE,
  SESSION_ROLES,
  isModelAlias,
  isModelProfile,
  isModelProfileChoice,
  type ModelAlias,
  type ModelProfile,
  type ModelProfileChoice,
} from '../app/daemon/models.ts';
import { validateSettingValue } from '../app/shared/settings.ts';
import type { SessionRole } from '../app/shared/types.ts';

const USAGE =
  'Usage: node scripts/seed-models.ts <balanced|quality|savings|custom> [dbPath]\n' +
  '       node scripts/seed-models.ts [--profile=<balanced|quality|savings|custom>] [--model-<role>=<opus|sonnet|haiku> ...] [dbPath]\n' +
  'A per-role flag always wins over the profile. --profile=custom with no per-role flags writes the balanced defaults.';

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(1);
}

function parseArgs(argv: string[]): {
  profile: ModelProfileChoice;
  overrides: Partial<Record<SessionRole, ModelAlias>>;
  dbPath: string | null;
} {
  let profile: ModelProfileChoice | null = null;
  const overrides: Partial<Record<SessionRole, ModelAlias>> = {};
  let dbPath: string | null = null;
  for (const arg of argv) {
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!isModelProfileChoice(value)) fail(`Unknown model profile: ${value}`);
      profile = value;
      continue;
    }
    const roleMatch = arg.match(/^--model-(planner|implement|fix|review|verify)=(.+)$/);
    if (roleMatch) {
      const role = roleMatch[1] as SessionRole;
      const value = roleMatch[2] as string;
      if (!isModelAlias(value)) {
        fail(`Invalid model for ${role}: ${value} (use opus, sonnet, or haiku)`);
      }
      overrides[role] = value;
      continue;
    }
    if (arg.startsWith('--')) fail(`Unknown option: ${arg}`);
    if (profile === null && isModelProfileChoice(arg)) {
      profile = arg;
      continue;
    }
    if (dbPath === null) {
      dbPath = arg;
      continue;
    }
    fail(`Unexpected argument: ${arg}`);
  }
  if (profile === null) {
    if (Object.keys(overrides).length > 0) profile = 'balanced';
    else fail('A model profile is required.');
  }
  return { profile, overrides, dbPath };
}

function seed(
  profile: ModelProfileChoice,
  overrides: Partial<Record<SessionRole, ModelAlias>>,
  dbPath: string,
): void {
  const base: ModelProfile = profile === 'custom' ? 'balanced' : profile;
  const models: Record<SessionRole, ModelAlias> = { ...MODEL_PROFILE_DEFAULTS[base] };
  for (const role of SESSION_ROLES) {
    if (overrides[role]) models[role] = overrides[role] as ModelAlias;
  }
  const db = openDatabase(dbPath);
  try {
    applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
    for (const role of SESSION_ROLES) {
      const key = MODEL_SETTING_KEY_BY_ROLE[role];
      const model = models[role];
      const check = validateSettingValue(key, model);
      if (!check.ok) throw new Error(check.reason);
      const existing = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as
        | { value: string }
        | undefined;
      if (existing) {
        console.log(`skip ${key}: already set to ${existing.value}`);
        continue;
      }
      db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run(key, model);
      console.log(`set ${key} = ${model}`);
    }
    console.log(`model profile ${profile} applied to ${dbPath}`);
  } finally {
    db.close();
  }
}

const { profile, overrides, dbPath } = parseArgs(process.argv.slice(2));
const resolvedDbPath = dbPath ? path.resolve(dbPath) : resolveDbPath({});
fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true });
seed(profile, overrides, resolvedDbPath);
