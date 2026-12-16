import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';

export interface LsofProcess {
  pid: number;
  command: string;
  cwd: string;
}

export function buildLsofCommand(user: string): string[] {
  return ['lsof', '-a', '-u', user, '-d', 'cwd', '-Fpn'];
}

export function parseLsofCwdOutput(output: string): LsofProcess[] {
  const procs: LsofProcess[] = [];
  let current: { pid?: number; command?: string; cwd?: string } = {};
  const flush = (): void => {
    if (current.pid !== undefined && current.cwd) {
      procs.push({ pid: current.pid, command: current.command ?? '', cwd: current.cwd });
    }
    current = {};
  };
  for (const line of output.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      flush();
      const pid = Number(value);
      if (Number.isFinite(pid)) current.pid = pid;
    } else if (field === 'c') {
      current.command = value;
    } else if (field === 'n') {
      current.cwd = value;
    }
  }
  flush();
  return procs;
}

export function filterWorktreeProcesses(
  procs: LsofProcess[],
  worktreeRoots: string[],
): LsofProcess[] {
  return procs.filter((p) =>
    worktreeRoots.some((root) => p.cwd === root || p.cwd.startsWith(`${root}/`)),
  );
}

export function killPlan(procs: LsofProcess[]): { sigtermPids: number[]; note: string } {
  return {
    sigtermPids: procs.map((p) => p.pid),
    note: 'SIGTERM first; SIGKILL after 5s if still alive',
  };
}

export interface CliTranscriptTargets {

  sessionDir: string;

  toolResultsDir: string;

  tmpDir: string;
}

export function cliTranscriptTargets(
  homeDir: string,
  uid: string,
  cwdEncoded: string,
): CliTranscriptTargets {
  const sessionDir = `${homeDir}/.claude/projects/${cwdEncoded}`;
  return {
    sessionDir,
    toolResultsDir: `${sessionDir}/tool-results`,
    tmpDir: `/private/tmp/claude-${uid}/${cwdEncoded}`,
  };
}

export interface CleanupCandidate {
  kind: 'task_worktree' | 'orphan_dir';
  goal_id: number | null;
  task_id: number | null;
  goal_status: string | null;
  branch: string | null;
  path: string;
  exists: boolean;
  safe: boolean;
  blockers: string[];
}

export function scanCleanupCandidates(
  db: DatabaseSync,
  workRoot: string,
  dirtyCheck: (dir: string) => boolean = defaultDirtyCheck,
): CleanupCandidate[] {
  const rows = db
    .prepare(
      `SELECT t.id AS task_id, t.goal_id, t.branch, t.worktree_path, g.status AS goal_status,
              EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id AND r.ended_at IS NULL) AS active_run
         FROM tasks t JOIN goals g ON g.id = t.goal_id
        WHERE t.worktree_path IS NOT NULL AND g.status IN ('done', 'cancelled', 'failed')
        ORDER BY t.id`,
    )
    .all() as Array<{
    task_id: number;
    goal_id: number;
    branch: string | null;
    worktree_path: string;
    goal_status: string;
    active_run: number;
  }>;
  const knownPaths = new Set<string>();
  const candidates: CleanupCandidate[] = [];
  for (const row of rows) {
    const abs = path.join(workRoot, row.worktree_path);
    knownPaths.add(path.resolve(abs));
    const exists = fs.existsSync(abs);
    const blockers: string[] = [];
    if (!exists) blockers.push('missing_dir');
    if (row.active_run) blockers.push('active_run');
    if (row.goal_status !== 'done') blockers.push('goal_not_done');
    if (exists && dirtyCheck(abs)) blockers.push('dirty_files');
    candidates.push({
      kind: 'task_worktree',
      goal_id: row.goal_id,
      task_id: row.task_id,
      goal_status: row.goal_status,
      branch: row.branch,
      path: abs,
      exists,
      safe: blockers.length === 0,
      blockers,
    });
  }
  const worktreesDir = path.join(workRoot, 'worktrees');
  if (fs.existsSync(worktreesDir)) {
    for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const abs = path.join(worktreesDir, entry.name);
      if (knownPaths.has(path.resolve(abs))) continue;
      const inDb = db
        .prepare(`SELECT id FROM tasks WHERE worktree_path = ? LIMIT 1`)
        .get(`worktrees/${entry.name}`);
      if (inDb) continue;
      candidates.push({
        kind: 'orphan_dir',
        goal_id: null,
        task_id: null,
        goal_status: null,
        branch: null,
        path: abs,
        exists: true,
        safe: false,
        blockers: ['orphan_no_db_record'],
      });
    }
  }
  return candidates;
}

function defaultDirtyCheck(dir: string): boolean {
  try {
    const out = execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
      encoding: 'utf-8',
      timeout: 10000,
    });
    return out.trim().length > 0;
  } catch {
    return true;
  }
}

export function deleteSafeCleanupCandidates(
  db: DatabaseSync,
  workRoot: string,
): { deleted: string[]; skipped: string[] } {
  const candidates = scanCleanupCandidates(db, workRoot);
  const deleted: string[] = [];
  const skipped: string[] = [];
  for (const candidate of candidates) {
    if (!candidate.safe || candidate.goal_status !== 'done') {
      skipped.push(candidate.path);
      continue;
    }
    fs.rmSync(candidate.path, { recursive: true, force: false });
    if (candidate.task_id !== null) {
      db.prepare(`UPDATE tasks SET worktree_path = NULL WHERE id = ?`).run(candidate.task_id);
    }
    deleted.push(candidate.path);
  }
  return { deleted, skipped };
}
