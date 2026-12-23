import fs from 'node:fs';
import path from 'node:path';

export function ensureModuleBoundary(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, 'package.json');
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, '{\n  "private": true\n}\n', { mode: 0o600 });
  }
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'task';
}

export function branchName(factoryId: string, goalId: number, slug: string): string {
  return `factory/${factoryId}/g${goalId}-${slugify(slug)}`;
}

export function worktreePath(factoryId: string, goalId: number, taskId: number): string {
  return `worktrees/${factoryId}-g${goalId}-t${taskId}`;
}

function worktreePathUsable(absPath: string): boolean {
  if (!fs.existsSync(absPath)) return true;
  if (fs.existsSync(path.join(absPath, '.git'))) return true;
  try {
    return fs.statSync(absPath).isDirectory() && fs.readdirSync(absPath).length === 0;
  } catch {
    return false;
  }
}

export function availableWorktreePath(
  workRoot: string,
  relPath: string,
  suffix: string = Date.now().toString(36),
): string {
  if (worktreePathUsable(path.join(workRoot, relPath))) return relPath;
  let candidate = `${relPath}-r${suffix}`;
  let n = 2;
  while (!worktreePathUsable(path.join(workRoot, candidate))) {
    candidate = `${relPath}-r${suffix}-${n}`;
    n += 1;
  }
  return candidate;
}

export function buildFetchCommand(repoPath: string): string[] {
  return ['git', '-C', repoPath, 'fetch'];
}

export function buildWorktreeAddCommand(
  repoPath: string,
  worktree: string,
  branch: string,
  defaultBranch: string,
): string[] {
  return ['git', '-C', repoPath, 'worktree', 'add', worktree, '-b', branch, `origin/${defaultBranch}`];
}

export function buildWorktreeRemoveCommand(repoPath: string, worktree: string): string[] {
  return ['git', '-C', repoPath, 'worktree', 'remove', worktree];
}

export function buildPushCommand(
  branch: string,
  caller: 'daemon' | 'session',
  repoPath?: string,
): string[] {
  if (caller !== 'daemon') {
    throw new Error('push is daemon-only: sessions must not call git push or gh');
  }
  return repoPath
    ? ['git', '-C', repoPath, 'push', 'origin', branch]
    : ['git', 'push', 'origin', branch];
}

export function buildPrCreateCommand(
  title: string,
  body: string,
  baseBranch: string,
  caller: 'daemon' | 'session',
  repo?: string,
  headBranch?: string,
): string[] {
  if (caller !== 'daemon') {
    throw new Error('open_pr is daemon-only: sessions must not call gh');
  }
  const head = headBranch ? ['--head', headBranch] : [];
  return repo
    ? ['gh', 'pr', 'create', '-R', repo, '--base', baseBranch, ...head, '--title', title, '--body', body]
    : ['gh', 'pr', 'create', '--base', baseBranch, ...head, '--title', title, '--body', body];
}

export const PR_VIEW_FIELDS = 'state,mergedAt,url';
export const PR_CHECK_FIELDS = `${PR_VIEW_FIELDS},headRefOid,mergeable,statusCheckRollup`;

export function buildPrViewCommand(target: string, repo?: string, fields = PR_VIEW_FIELDS): string[] {
  if (target.startsWith('-')) {
    throw new Error('pr view target must not start with -');
  }
  const repoArgs = repo ? ['-R', repo] : [];
  return ['gh', 'pr', 'view', ...repoArgs, '--json', fields, '--', target];
}
