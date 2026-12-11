import type { DatabaseSync } from 'node:sqlite';
import type { SessionRole, RunTrigger, ModelAlias } from '../shared/types.ts';
import { MODEL_ALIASES } from '../shared/types.ts';
import { getSetting } from '../shared/settings.ts';

export { MODEL_ALIASES };
export type { ModelAlias };

export const DEFAULT_MODEL_BY_ROLE: Record<SessionRole, ModelAlias> = {
  planner: 'sonnet',
  implement: 'sonnet',
  fix: 'haiku',
  review: 'sonnet',
  verify: 'haiku',
};

export const MODEL_PROFILES = ['balanced', 'quality', 'savings'] as const;

export type ModelProfile = (typeof MODEL_PROFILES)[number];

export const MODEL_PROFILE_CHOICES = ['balanced', 'quality', 'savings', 'custom'] as const;

export type ModelProfileChoice = (typeof MODEL_PROFILE_CHOICES)[number];

export const SESSION_ROLES: SessionRole[] = ['planner', 'implement', 'fix', 'review', 'verify'];

export const MODEL_PROFILE_DEFAULTS: Record<ModelProfile, Record<SessionRole, ModelAlias>> = {
  balanced: { planner: 'sonnet', implement: 'sonnet', fix: 'haiku', review: 'sonnet', verify: 'haiku' },
  quality: { planner: 'opus', implement: 'opus', fix: 'sonnet', review: 'opus', verify: 'sonnet' },
  savings: { planner: 'sonnet', implement: 'haiku', fix: 'haiku', review: 'sonnet', verify: 'haiku' },
};

export const DEFAULT_MODEL_PROFILE: ModelProfile = 'balanced';

export function isModelProfile(value: string): value is ModelProfile {
  return (MODEL_PROFILES as readonly string[]).includes(value);
}

export function isModelProfileChoice(value: string): value is ModelProfileChoice {
  return (MODEL_PROFILE_CHOICES as readonly string[]).includes(value);
}

export function profileModels(profile: ModelProfile): Record<SessionRole, ModelAlias> {
  return MODEL_PROFILE_DEFAULTS[profile];
}

export const MODEL_SETTING_KEY_BY_ROLE: Record<SessionRole, string> = {
  planner: 'model_planner',
  implement: 'model_implement',
  fix: 'model_fix',
  review: 'model_review',
  verify: 'model_verify',
};

export const RETRO_MODEL: ModelAlias = 'haiku';

export function isModelAlias(value: string): value is ModelAlias {
  return (MODEL_ALIASES as readonly string[]).includes(value);
}

export function resolveModel(
  role: SessionRole,
  trigger: RunTrigger,
  db?: DatabaseSync,
): ModelAlias {
  if (db) {
    const override = getSetting(db, MODEL_SETTING_KEY_BY_ROLE[role]);
    if (override !== null && isModelAlias(override)) return override;
  }
  if (trigger === 'retro') return RETRO_MODEL;
  return DEFAULT_MODEL_BY_ROLE[role];
}

export function effectiveModels(db?: DatabaseSync): Record<SessionRole, ModelAlias> {
  const out = {} as Record<SessionRole, ModelAlias>;
  for (const role of SESSION_ROLES) {
    out[role] = resolveModel(role, 'start', db);
  }
  return out;
}

export function matchProfile(
  models: Record<SessionRole, ModelAlias>,
): ModelProfile | 'custom' {
  for (const profile of MODEL_PROFILES) {
    const preset = MODEL_PROFILE_DEFAULTS[profile];
    if (SESSION_ROLES.every((role) => preset[role] === models[role])) return profile;
  }
  return 'custom';
}

export function matchStoredProfile(db: DatabaseSync): ModelProfile | 'custom' {
  return matchProfile(effectiveModels(db));
}
