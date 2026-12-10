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
