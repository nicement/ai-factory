import type { PlanContract, PlanTaskInput, TaskKind } from '../shared/types.ts';

export const FACTORY_TOOLS: readonly string[] = [
  'submit_plan',
  'resolve_blocks',
  'escalate_to_human',
  'propose_knowledge',
  'lookup_decisions',
  'record_assumption',
  'block',
  'report_progress',
  'attach_artifact',
  'push_branch',
  'open_pr',
  'submit_review',
];

export const VERIFY_TIMEOUT_MS = 120000;

export const VERIFY_ALLOWED_COMMANDS: readonly string[] = [
  'npm test',
  'npm run typecheck',
  'pnpm test',
  'pnpm run typecheck',
  'node --test',
  'grep',
  'git status',
  'git diff',
  'git log',
  'ls',
  'cat',
];

const VERIFY_SHELL_META = /[|;&$`\\\n\r<>]/;

export function splitArgv(text: string): string[] | null {
  const argv: string[] = [];
  let current = '';
  let quote: string | null = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1] as string;
        i += 1;
      } else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        argv.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return null;
  if (hasToken) argv.push(current);
  return argv;
}

export function parseVerifyCommand(
  cmd: string,
): { ok: true; argv: string[] } | { ok: false; reason: string } {
  const trimmed = cmd.trim();
  if (!trimmed) return { ok: false, reason: 'verify_cmd: empty' };
  if (VERIFY_SHELL_META.test(trimmed)) {
    return { ok: false, reason: 'verify_cmd: shell metacharacters are not allowed' };
  }
  const argv = splitArgv(trimmed);
  if (!argv || argv.length === 0) return { ok: false, reason: 'verify_cmd: could not parse' };
  const head = argv[0] as string;
  if (head.startsWith('-')) return { ok: false, reason: 'verify_cmd: command must not start with -' };
  if (head === 'npm') {
    const rest = argv.slice(1).join(' ');
    if (rest === 'test' || rest.startsWith('test -- ') || rest === 'run typecheck') {
      return { ok: true, argv };
    }
    return { ok: false, reason: 'verify_cmd: only "npm test" and "npm run typecheck" are allowed' };
  }
  if (head === 'pnpm') {
    const script = argv[1] ?? '';
    if (script === 'test' || script.startsWith('test:')) {
      for (const arg of argv.slice(2)) {
        if (arg.startsWith('-') && arg !== '--') {
          return { ok: false, reason: 'verify_cmd: pnpm test takes only a -- filter' };
        }
      }
      return { ok: true, argv };
    }
    if (script === 'run' && argv[2] === 'typecheck' && argv.length === 3) {
      return { ok: true, argv };
    }
    return { ok: false, reason: 'verify_cmd: only "pnpm test" and "pnpm run typecheck" are allowed' };
  }
  if (head === 'node') {
    if (argv[1] === '--test') {
      for (const arg of argv.slice(2)) {
        if (arg.startsWith('-')) return { ok: false, reason: 'verify_cmd: node --test takes no flags' };
      }
      return { ok: true, argv };
    }
    return { ok: false, reason: 'verify_cmd: only "node --test" is allowed' };
  }
  if (head === 'grep' || head === 'ls' || head === 'cat') {
    return { ok: true, argv };
  }
  if (head === 'git') {
    if (argv[1] === 'status' || argv[1] === 'diff' || argv[1] === 'log') {
      for (const arg of argv.slice(2)) {
        if (arg.startsWith('-') && arg !== '--stat' && arg !== '--oneline') {
          return { ok: false, reason: 'verify_cmd: git read-only flags are limited to --stat and --oneline' };
        }
      }
      return { ok: true, argv };
    }
    return { ok: false, reason: 'verify_cmd: only read-only git status, diff, and log are allowed' };
  }
  return { ok: false, reason: `verify_cmd: command not allowed: ${head}` };
}

export function isAllowedVerifyCommand(cmd: string): boolean {
  return parseVerifyCommand(cmd).ok;
}

export interface PlanTaskDraft {
  key?: string;
  kind?: string;
  title?: string;
  depends_on?: string[];
  contract?: Partial<PlanContract>;
}

export interface PlanSubmissionDraft {
  summary?: string;
  decisions?: Array<{ topic?: string; choice?: string; rationale?: string }>;
  tasks?: PlanTaskDraft[];
}

const TASK_KINDS: ReadonlySet<string> = new Set(['implement', 'fix', 'review', 'verify']);

export function validatePlanContract(contract: Partial<PlanContract> | undefined): string[] {
  const errors: string[] = [];
  if (!contract) return ['contract: missing'];
  if (!contract.spec?.trim()) errors.push('contract.spec: missing');
  if (!contract.acceptance?.trim()) errors.push('contract.acceptance: missing');
  if (!contract.scope_in?.length) errors.push('contract.scope_in: empty');
  if (!contract.scope_out?.length) errors.push('contract.scope_out: empty');
  if (!contract.owned_paths?.length) errors.push('contract.owned_paths: empty');
  if (!contract.defaults?.length) errors.push('contract.defaults: empty');
  if (!contract.verify_cmd?.trim()) errors.push('contract.verify_cmd: missing');
  else {
    const parsed = parseVerifyCommand(contract.verify_cmd);
    if (!parsed.ok) errors.push(`contract.verify_cmd: ${parsed.reason}`);
  }
  if (!contract.topics?.length) errors.push('contract.topics: empty');
  return errors;
}

function pathsOverlap(a: readonly string[], b: readonly string[]): string[] {
  const setB = new Set(b);
  return a.filter((p) => setB.has(p));
}

export function validatePlanSubmission(submission: PlanSubmissionDraft): string[] {
  const errors: string[] = [];
  if (!submission.summary?.trim()) errors.push('summary: missing');
  if (!submission.tasks?.length) return [...errors, 'tasks: empty'];
  const tasks = submission.tasks;

  const keys = new Set<string>();
  for (const task of tasks) {
    const label = task.key ?? '(no key)';
    if (!task.key?.trim()) errors.push('task.key: missing');
    else if (keys.has(task.key)) errors.push(`task.key: duplicate ${task.key}`);
    else keys.add(task.key);
    if (!task.kind || !TASK_KINDS.has(task.kind)) {
      errors.push(`task ${label}: kind must be one of implement|fix|review|verify`);
    }
    if (!task.title?.trim()) errors.push(`task ${label}: title missing`);
    if (!Array.isArray(task.depends_on)) errors.push(`task ${label}: depends_on must be an array`);
    for (const err of validatePlanContract(task.contract)) {
      errors.push(`task ${label}: ${err}`);
    }
  }

  for (const task of tasks) {
    for (const dep of task.depends_on ?? []) {
      if (dep === task.key) errors.push(`task ${task.key}: depends on itself`);
      else if (!keys.has(dep)) errors.push(`task ${task.key}: depends on unknown ${dep}`);
    }
  }

  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i];
      const b = tasks[j];
      if (!a || !b) continue;
      const depends =
        (a.depends_on ?? []).includes(b.key ?? '') || (b.depends_on ?? []).includes(a.key ?? '');
      if (depends) continue;
      const overlap = pathsOverlap(a.contract?.owned_paths ?? [], b.contract?.owned_paths ?? []);
      if (overlap.length) {
        errors.push(
          `tasks ${a.key} and ${b.key}: owned_paths overlap (${overlap.join(', ')})`,
        );
      }
    }
  }
  return errors;
}

export function normalizePlanTasks(tasks: PlanTaskDraft[]): PlanTaskInput[] {
  return tasks.map((t) => ({
    key: t.key ?? '',
    kind: (t.kind ?? 'implement') as TaskKind,
    title: t.title ?? '',
    depends_on: t.depends_on ?? [],
    contract: t.contract as PlanContract,
  }));
}

export function validateBranchForPush(
  branch: string,
  factoryId: string,
  goalId: number,
): { ok: boolean; reason?: string } {
  const prefix = `factory/${factoryId}/g${goalId}-`;
  if (!branch.startsWith(prefix)) {
    return { ok: false, reason: `branch must start with ${prefix}` };
  }
  return { ok: true };
}

export function prBaseBranch(defaultBranch: string): string {
  return defaultBranch;
}

export function checkOnePrPerGoal(existingPrCount: number): { ok: boolean; reason?: string } {
  if (existingPrCount >= 1) {
    return { ok: false, reason: 'one PR per goal: a PR already exists' };
  }
  return { ok: true };
}

export interface ReviewFinding {
  file?: string;
  line?: number;
  severity?: string;
  summary?: string;
}

export interface ReviewSubmission {
  verdict?: string;
  findings?: ReviewFinding[];
  assumptions?: Array<{ decision_id?: number; verdict?: string; reason?: string }>;
}

export function validateReviewSubmission(review: ReviewSubmission): string[] {
  const errors: string[] = [];
  if (review.verdict !== 'pass' && review.verdict !== 'changes') {
    errors.push('verdict must be pass or changes');
  }
  for (const finding of review.findings ?? []) {
    if (!finding.summary?.trim()) errors.push('finding.summary: missing');
  }
  for (const assumption of review.assumptions ?? []) {
    if (assumption.verdict !== 'accepted' && assumption.verdict !== 'rejected') {
      errors.push(`assumption ${assumption.decision_id ?? '?'}: verdict must be accepted or rejected`);
    }
  }
  return errors;
}

export const BLOCK_TOPICS: readonly string[] = [
  'scope_out',
  'owned_paths',
  'public_api',
  'db_schema',
  'data_delete',
  'security',
  'new_dependency',
  'contradictory_acceptance',
];

export function isBlockTopic(topic: string): boolean {
  return BLOCK_TOPICS.some(
    (t) => topic === t || topic.startsWith(`${t}/`) || topic.startsWith(`${t}:`),
  );
}
