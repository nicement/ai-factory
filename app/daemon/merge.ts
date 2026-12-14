import { execFileSync } from 'node:child_process';
import { buildPrViewCommand } from './git.ts';

export type PrState = 'merged' | 'closed' | 'open' | 'unknown';

export interface PrView {
  state: PrState;
  mergedAt: string | null;
}

export function parsePrView(text: string): PrView {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { state: 'unknown', mergedAt: null };
  }
  const state = typeof data['state'] === 'string' ? data['state'].toUpperCase() : '';
  if (state === 'MERGED') {
    return {
      state: 'merged',
      mergedAt: typeof data['mergedAt'] === 'string' ? (data['mergedAt'] as string) : null,
    };
  }
  if (state === 'CLOSED') return { state: 'closed', mergedAt: null };
  if (state === 'OPEN') return { state: 'open', mergedAt: null };
  return { state: 'unknown', mergedAt: null };
}

export function defaultViewPr(target: string, repo?: string): string {
  const argv = buildPrViewCommand(target, repo);
  return execFileSync(argv[0], argv.slice(1), { encoding: 'utf-8' });
}

export function prBranchFromArtifactRef(ref: string): string | null {
  if (!ref.startsWith('pr:')) return null;
  const branch = ref.slice(3);
  return branch.length > 0 ? branch : null;
}

export function prTargetFromArtifactRef(ref: string): string | null {
  if (/^https?:\/\//.test(ref)) return ref;
  return prBranchFromArtifactRef(ref);
}
