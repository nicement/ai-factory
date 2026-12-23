import type { DatabaseSync } from 'node:sqlite';
import { MODEL_ALIASES } from './types.ts';

export type SettingType = 'boolean' | 'number' | 'string';

export interface SettingDefinition {
  key: string;
  type: SettingType;
  default: string;
  min?: number;
  max?: number;
  allowed?: readonly string[];
  pattern?: RegExp;
}

export const SETTING_REGISTRY: readonly SettingDefinition[] = [
  { key: 'transcript_quota_gb', type: 'number', default: '20', min: 1, max: 1000 },
  { key: 'block_batch_minutes', type: 'number', default: '10', min: 1, max: 1440 },
  { key: 'factory2_enabled', type: 'boolean', default: '0' },
  { key: 'daemon_poll_ms', type: 'number', default: '30000', min: 5000, max: 600000 },
  { key: 'max_parallel', type: 'number', default: '4', min: 1, max: 8 },
  { key: 'model_planner', type: 'string', default: 'sonnet', allowed: MODEL_ALIASES },
  { key: 'model_implement', type: 'string', default: 'sonnet', allowed: MODEL_ALIASES },
  { key: 'model_fix', type: 'string', default: 'haiku', allowed: MODEL_ALIASES },
  { key: 'model_review', type: 'string', default: 'sonnet', allowed: MODEL_ALIASES },
  { key: 'model_verify', type: 'string', default: 'haiku', allowed: MODEL_ALIASES },
  { key: 'rule_master_auto_resolve', type: 'boolean', default: '1' },
  { key: 'rule_report_no_pr', type: 'boolean', default: '1' },
  { key: 'rule_max_fix_rounds', type: 'number', default: '2', min: 0, max: 10 },
  { key: 'rule_pr_followup', type: 'boolean', default: '1' },
  { key: 'rule_agent_add_steps', type: 'boolean', default: '1' },
  { key: 'rule_gate_mode', type: 'string', default: 'enforce', allowed: ['off', 'observe', 'enforce'] },
  { key: 'rule_auto_approve_low_risk', type: 'boolean', default: '1' },
  { key: 'other_input_usd_per_mtok', type: 'number', default: '3', min: 0, max: 1000 },
  { key: 'other_output_usd_per_mtok', type: 'number', default: '15', min: 0, max: 1000 },
  { key: 'provider_planner', type: 'string', default: 'claude', allowed: ['claude', 'codex', 'gemini'] },
  { key: 'provider_implement', type: 'string', default: 'claude', allowed: ['claude', 'codex', 'gemini'] },
  { key: 'provider_fix', type: 'string', default: 'claude', allowed: ['claude', 'codex', 'gemini'] },
  { key: 'provider_review', type: 'string', default: 'claude', allowed: ['claude', 'codex', 'gemini'] },
  { key: 'provider_verify', type: 'string', default: 'claude', allowed: ['claude', 'codex', 'gemini'] },
  { key: 'provider_master', type: 'string', default: 'claude', allowed: ['claude', 'codex', 'gemini'] },
  { key: 'digest_time', type: 'string', default: '08:30', pattern: /^(([01]\d|2[0-3]):[0-5]\d)?$/ },
  { key: 'model_strengths', type: 'string', default: '' },
  { key: 'global_rules', type: 'string', default: '보고서·계획서 작성 목표는 PR을 만들지 않는다. 결과는 대시보드 보고서로 끝낸다.\n사람에게 묻기 전에 결정 기록을 확인한다. 같은 질문을 반복하지 않는다.\n개입 카드 첫 줄은 비전문가도 이해할 수 있는 한 문장 요약으로 쓴다. 기술 상세는 뒤에 둔다.' },
];

export const TRANSCRIPT_QUOTA_GB_KEY = 'transcript_quota_gb';
export const BLOCK_BATCH_MINUTES_KEY = 'block_batch_minutes';
export const FACTORY2_ENABLED_KEY = 'factory2_enabled';
export const DAEMON_POLL_MS_KEY = 'daemon_poll_ms';
export const MAX_PARALLEL_KEY = 'max_parallel';
export const MODEL_PLANNER_KEY = 'model_planner';
export const MODEL_IMPLEMENT_KEY = 'model_implement';
export const MODEL_FIX_KEY = 'model_fix';
export const MODEL_REVIEW_KEY = 'model_review';
export const MODEL_VERIFY_KEY = 'model_verify';

export function settingDefinition(key: string): SettingDefinition | null {
  return SETTING_REGISTRY.find((d) => d.key === key) ?? null;
}

export function validateSettingValue(
  key: string,
  value: string,
): { ok: true } | { ok: false; reason: string } {
  const def = settingDefinition(key);
  if (!def) return { ok: false, reason: `unknown setting: ${key}` };
  if (def.type === 'boolean') {
    if (value !== '0' && value !== '1') {
      return { ok: false, reason: `setting ${key} must be '0' or '1'` };
    }
    return { ok: true };
  }
  if (def.type === 'string') {
    if (def.allowed && !def.allowed.includes(value)) {
      return { ok: false, reason: `setting ${key} must be one of ${def.allowed.join(', ')}` };
    }
    if (def.pattern && !def.pattern.test(value)) return { ok: false, reason: `setting ${key} has an invalid format` };
    return { ok: true };
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return { ok: false, reason: `setting ${key} must be a number` };
  }
  if (def.min !== undefined && parsed < def.min) {
    return { ok: false, reason: `setting ${key} must be at least ${def.min}` };
  }
  if (def.max !== undefined && parsed > def.max) {
    return { ok: false, reason: `setting ${key} must be at most ${def.max}` };
  }
  return { ok: true };
}

export function getSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function getSettingNumber(db: DatabaseSync, key: string, fallback: number): number {
  const raw = getSetting(db, key);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function getSettingBoolean(db: DatabaseSync, key: string, fallback: boolean): boolean {
  const raw = getSetting(db, key);
  if (raw === null) return fallback;
  if (raw === '1') return true;
  if (raw === '0') return false;
  return fallback;
}

export function getSettingString(db: DatabaseSync, key: string, fallback: string): string {
  const raw = getSetting(db, key);
  return raw === null ? fallback : raw;
}

export function settingDefault(key: string): string | null {
  return settingDefinition(key)?.default ?? null;
}
