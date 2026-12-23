import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildPrViewCommand, PR_CHECK_FIELDS, PR_VIEW_FIELDS } from './git.ts';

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

export async function defaultViewPr(target: string, repo?: string): Promise<string> {
  const view = async (fields: string): Promise<string> => {
    const argv = buildPrViewCommand(target, repo, fields);
    const { stdout } = await promisify(execFile)(argv[0] as string, argv.slice(1), { encoding: 'utf-8', timeout: 30000 });
    return stdout;
  };
  return view(PR_CHECK_FIELDS).catch(() => view(PR_VIEW_FIELDS));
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
