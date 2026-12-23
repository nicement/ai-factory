import path from 'node:path';
import type { PlanContract, PlanTaskInput, TaskKind } from '../shared/types.ts';
import { globToRegExp } from './sessions.ts';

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

export function weakVerifyReason(cmd: string, deliverable: 'code' | 'report'): string | null {
  const parsed = parseVerifyCommand(cmd);
  if (!parsed.ok) return null;
  const [head, ...args] = parsed.argv;
  const operands = args.filter((arg) => !arg.startsWith('-'));
  if (head === 'git') return 'git status, diff, and log pass whatever the result is';
  if (head === 'ls' || head === 'cat') {
    if (deliverable === 'code') return `${head} only shows that a file exists, not that the change works`;
    if (operands.length === 0) return `${head} needs the report file path`;
  }
  if (head === 'grep') {
    if (operands.length < 2 && !args.some((arg) => arg === '-e' || arg === '-f')) return 'grep needs a pattern and a file';
    if (/^(?:|\.|\.\*|\^|\$)$/.test(operands[0] ?? '')) return 'grep pattern matches anything';
  }
  return null;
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
  deliverable?: string;
  summary?: string;
  decisions?: Array<{ topic?: string; choice?: string; rationale?: string }>;
  tasks?: PlanTaskDraft[];
}

const TASK_KINDS: ReadonlySet<string> = new Set(['implement', 'verify']);

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => String(item)).join('\n');
  return '';
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string' && value.trim()) return [value];
  return [];
}

export function normalizePlanSubmission(draft: PlanSubmissionDraft): PlanSubmissionDraft {
  const raw = draft as unknown as Record<string, unknown>;
  const tasks = Array.isArray(raw['tasks']) ? (raw['tasks'] as Array<Record<string, unknown>>) : [];
  return {
    deliverable: asText(raw['deliverable']) === 'report' ? 'report' : 'code',
    summary: asText(raw['summary']),
    decisions: (Array.isArray(raw['decisions']) ? raw['decisions'] : []).map((item) => {
      const decision = item as Record<string, unknown>;
      return {
        topic: asText(decision['topic']),
        choice: asText(decision['choice']),
        rationale: asText(decision['rationale']),
      };
    }),
    tasks: tasks.map((task) => {
      const contract = (task['contract'] ?? {}) as Record<string, unknown>;
      return {
        key: asText(task['key']),
        kind: asText(task['kind']),
        title: asText(task['title']),
        depends_on: asList(task['depends_on']),
        contract: {
          spec: asText(contract['spec']),
          acceptance: asText(contract['acceptance']),
          scope_in: asList(contract['scope_in']),
          scope_out: asList(contract['scope_out']).length
            ? asList(contract['scope_out'])
            : ['명시된 제외 범위 없음'],
          owned_paths: asList(contract['owned_paths']),
          defaults: asList(contract['defaults']).length
            ? asList(contract['defaults'])
            : ['계획에 명시된 기본값 없음'],
          verify_cmd: asText(contract['verify_cmd']),
          topics: asList(contract['topics']).length ? asList(contract['topics']) : ['general'],
        },
      };
    }),
  };
}

export function validatePlanContract(contract: Partial<PlanContract> | undefined): string[] {
  const errors: string[] = [];
  if (!contract) return ['contract: missing'];
  if (typeof contract.spec !== 'string' || !contract.spec.trim()) errors.push('contract.spec: missing');
  if (typeof contract.acceptance !== 'string' || !contract.acceptance.trim()) errors.push('contract.acceptance: missing');
  if (!contract.scope_in?.length) errors.push('contract.scope_in: empty');
  if (!contract.scope_out?.length) errors.push('contract.scope_out: empty');
  if (!contract.owned_paths?.length) errors.push('contract.owned_paths: empty');
  if (!contract.defaults?.length) errors.push('contract.defaults: empty');
  if (typeof contract.verify_cmd !== 'string' || !contract.verify_cmd.trim()) errors.push('contract.verify_cmd: missing');
  else {
    const parsed = parseVerifyCommand(contract.verify_cmd);
    if (!parsed.ok) errors.push(`contract.verify_cmd: ${parsed.reason}`);
  }
  if (!contract.topics?.length) errors.push('contract.topics: empty');
  return errors;
}

function normalizeOwnedPath(owned: string): string {
  const normalized = path.posix.normalize(owned.trim().replaceAll('\\', '/'));
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

const LOCKFILES: readonly string[] = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

export function ownsPath(owned: string, file: string): boolean {
  const target = normalizeOwnedPath(file);
  const base = normalizeOwnedPath(owned);
  if (base === '.' || base === target || target.startsWith(`${base}/`)) return true;
  if (path.posix.basename(base) === 'package.json') {
    const dir = path.posix.dirname(base);
    if (path.posix.dirname(target) === dir && LOCKFILES.includes(path.posix.basename(target))) return true;
  }
  return /[*?]/.test(base) && globToRegExp(base).test(target);
}

export function filesOutsideScope(files: readonly string[], ownedPaths: readonly string[]): string[] {
  return files.filter((file) => !ownedPaths.some((owned) => ownsPath(owned, file)));
}

function pathsOverlap(a: readonly string[], b: readonly string[]): string[] {
  return a.filter((left) => b.some((right) => ownsPath(left, right) || ownsPath(right, left)));
}

const SENSITIVE_PATH =
  /(?:^|\/)(?:\.[^/]+|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile[^/]*|migrations\/.*|[^/]*\.(?:sh|sql|ya?ml))$|(?:^|\/)\.[^/]+\//;

export function isLowRiskPlan(
  submission: PlanSubmissionDraft,
  isDirectory: (relativePath: string) => boolean = () => false,
): boolean {
  const tasks = submission.tasks ?? [];
  const owned = tasks[0]?.contract?.owned_paths ?? [];
  if (tasks.length !== 1 || owned.length !== 1 || tasks[0]?.kind !== 'implement') return false;
  const raw = owned[0] as string;
  const file = normalizeOwnedPath(raw);
  if (/[*?]/.test(file) || /[\\/]\s*$/.test(raw)) return false;
  if (file === '.' || file.startsWith('..') || path.posix.isAbsolute(file)) return false;
  if (!path.posix.extname(file) || SENSITIVE_PATH.test(file)) return false;
  return !isDirectory(file);
}

const NO_PR_PATTERNS: readonly RegExp[] = [
  /pr\s*(?:을|를)?\s*(?:만들지\s*마|만들지\s*말|생성하지\s*마|없이|금지)/i,
  /pull\s*request\s*(?:을|를)?\s*(?:만들지\s*마|없이|금지)/i,
  /\b(?:do\s+not|don't|no)\s+(?:create\s+)?(?:a\s+)?(?:pr|pull\s+request)\b/i,
];

const NO_CODE_PATTERNS: readonly RegExp[] = [
  /(?:코드|소스)\s*(?:를|을|는|은)?\s*(?:수정하지\s*마|변경하지\s*마|고치지\s*마|수정\s*없이|변경\s*없이)/,
];

const REQUEST_END = String.raw`(?:\s*(?:해|하고|하여|하세요|하기|한다|해서|할\s*것|어|들어|들기|든다)?\s*(?:줘|주세요|주십시오|라)?\s*(?=[.,!\n]|$))`;

const REPORT_REQUEST_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`(?:계획|파악|분석|조사|보고서|리포트)\s*만\s*(?:작성|정리|만)?${REQUEST_END}`, 'm'),
  new RegExp(String.raw`(?:계획서|보고서|리포트)\s*(?:를|을|로)?\s*(?:작성|정리|만)${REQUEST_END}`, 'm'),
  /\b(?:plan|report|analysis|audit)\s+only\s*(?=[.,!\n]|$)/im,
];

const FEATURE_WORK_PATTERN =
  /(?:기능|화면|버튼|페이지|메뉴|버그|오류|에러|api|컴포넌트|자동화)(?:을|를|이|가|은|는)?[^.\n]{0,20}(?:추가|구현|개발|수정|고치|고쳐|개선|만들|변경|연결|삭제)/i;

export function goalForbidsPr(goalText: string): boolean {
  return NO_PR_PATTERNS.some((pattern) => pattern.test(goalText));
}

export function goalRequiresReportDeliverable(goalText: string): boolean {
  if (goalForbidsPr(goalText) || NO_CODE_PATTERNS.some((pattern) => pattern.test(goalText))) return true;
  if (FEATURE_WORK_PATTERN.test(goalText)) return false;
  return REPORT_REQUEST_PATTERNS.some((pattern) => pattern.test(goalText));
}

export function validatePlanSubmission(
  submission: PlanSubmissionDraft,
  goalText = '',
): string[] {
  const errors: string[] = [];
  if (!submission.summary?.trim()) errors.push('summary: missing');
  if (submission.deliverable && submission.deliverable !== 'code' && submission.deliverable !== 'report') {
    errors.push('deliverable: must be code or report');
  }
  if (goalText && goalRequiresReportDeliverable(goalText) && submission.deliverable !== 'report') {
    errors.push(
      'deliverable: the goal asks for a plan or report only and forbids a PR, so deliverable must be "report" with markdown report files only and no code changes',
    );
  }
  if (!submission.tasks?.length) return [...errors, 'tasks: empty'];
  const tasks = submission.tasks;

  const keys = new Set<string>();
  for (const task of tasks) {
    const label = task.key ?? '(no key)';
    if (!task.key?.trim()) errors.push('task.key: missing');
    else if (keys.has(task.key)) errors.push(`task.key: duplicate ${task.key}`);
    else keys.add(task.key);
    if (!task.kind || !TASK_KINDS.has(task.kind)) {
      errors.push(`task ${label}: kind must be one of implement|verify`);
    }
    if (!task.title?.trim()) errors.push(`task ${label}: title missing`);
    if (!Array.isArray(task.depends_on)) errors.push(`task ${label}: depends_on must be an array`);
    for (const err of validatePlanContract(task.contract)) {
      errors.push(`task ${label}: ${err}`);
    }
    const weak = weakVerifyReason(
      task.contract?.verify_cmd ?? '',
      submission.deliverable === 'report' ? 'report' : 'code',
    );
    if (weak) errors.push(`task ${label}: contract.verify_cmd: does not prove the result (${weak})`);
    if (submission.deliverable === 'report') {
      for (const ownedPath of task.contract?.owned_paths ?? []) {
        if (!ownedPath.toLowerCase().endsWith('.md')) {
          errors.push(
            `task ${label}: report deliverable owned_paths must be markdown report files only (${ownedPath})`,
          );
        }
      }
    }
  }

  for (const task of tasks) {
    for (const dep of task.depends_on ?? []) {
      if (dep === task.key) errors.push(`task ${task.key}: depends on itself`);
      else if (!keys.has(dep)) errors.push(`task ${task.key}: depends on unknown ${dep}`);
      else if (task.kind === 'implement' && tasks.find((other) => other.key === dep)?.kind === 'verify') {
        errors.push(`task ${task.key}: an implement task cannot depend on verify task ${dep}, verify runs after all implement tasks`);
      }
    }
  }

  const depsByKey = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.key) depsByKey.set(task.key, (task.depends_on ?? []).filter((dep) => keys.has(dep)));
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const findCycle = (key: string, path: string[]): string[] | null => {
    if (visiting.has(key)) return [...path.slice(path.indexOf(key)), key];
    if (visited.has(key)) return null;
    visiting.add(key);
    for (const dep of depsByKey.get(key) ?? []) {
      const cycle = findCycle(dep, [...path, key]);
      if (cycle) return cycle;
    }
    visiting.delete(key);
    visited.add(key);
    return null;
  };
  for (const key of depsByKey.keys()) {
    const cycle = findCycle(key, []);
    if (cycle) {
      errors.push(`tasks: dependency cycle ${cycle.join(' -> ')}`);
      break;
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

export function normalizeReviewSubmission(input: unknown): ReviewSubmission {
  const raw = (input ?? {}) as Record<string, unknown>;
  let verdict = typeof raw['verdict'] === 'string' ? raw['verdict'].trim().toLowerCase() : undefined;
  if (verdict === 'approved' || verdict === 'approve' || verdict === 'ok' || verdict === 'passed') verdict = 'pass';
  if (verdict === 'changes_requested' || verdict === 'request_changes' || verdict === 'reject' || verdict === 'rejected' || verdict === 'failed') verdict = 'changes';
  const rawFindings = Array.isArray(raw['findings']) ? raw['findings'] : [];
  const findings: ReviewFinding[] = rawFindings.map((finding) => {
    if (typeof finding === 'string') return { summary: finding };
    const f = (finding ?? {}) as Record<string, unknown>;
    const summary =
      (typeof f['summary'] === 'string' && f['summary']) ||
      (typeof f['message'] === 'string' && f['message']) ||
      (typeof f['description'] === 'string' && f['description']) ||
      (typeof f['title'] === 'string' && f['title']) ||
      '';
    return {
      file: typeof f['file'] === 'string' ? f['file'] : undefined,
      line: typeof f['line'] === 'number' ? f['line'] : undefined,
      severity: typeof f['severity'] === 'string' ? f['severity'] : undefined,
      summary,
    };
  }).filter((finding) => finding.summary?.trim());
  const rawAssumptions = Array.isArray(raw['assumptions']) ? raw['assumptions'] : [];
  const assumptions = rawAssumptions.map((assumption) => {
    const a = (assumption ?? {}) as Record<string, unknown>;
    let v = typeof a['verdict'] === 'string' ? a['verdict'].trim().toLowerCase() : undefined;
    if (v === 'accept' || v === 'ok' || v === 'pass') v = 'accepted';
    if (v === 'reject' || v === 'fail') v = 'rejected';
    return {
      decision_id: typeof a['decision_id'] === 'number' ? a['decision_id'] : undefined,
      verdict: v,
      reason: typeof a['reason'] === 'string' ? a['reason'] : undefined,
    };
  }).filter((a) => a.decision_id !== undefined && (a.verdict === 'accepted' || a.verdict === 'rejected'));
  return { verdict, findings, assumptions };
}

export function validateReviewSubmission(review: ReviewSubmission): string[] {
  const errors: string[] = [];
  if (review.verdict !== 'pass' && review.verdict !== 'changes' && review.verdict !== 'fail') {
    errors.push('verdict must be pass or changes');
  }
  if (
    (review.verdict === 'changes' || review.verdict === 'fail') &&
    !(review.findings ?? []).some((finding) => finding.summary?.trim())
  ) {
    errors.push('findings: at least one finding with a summary is required when changes are requested');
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
