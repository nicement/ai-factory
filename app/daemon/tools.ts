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
