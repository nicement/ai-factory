export type GoalStatus =
  | 'draft'
  | 'queued'
  | 'planning'
  | 'plan_review'
  | 'running'
  | 'reviewing'
  | 'fixing'
  | 'waiting_human'
  | 'ready_to_merge'
  | 'done'
  | 'paused'
  | 'limited'
  | 'failed'
  | 'cancelled';

export const ACTIVE_GOAL_STATUSES: readonly GoalStatus[] = [
  'planning',
  'plan_review',
  'running',
  'reviewing',
  'fixing',
];

export type TaskStatus = 'todo' | 'running' | 'blocked' | 'done' | 'failed' | 'cancelled';
export type TaskKind = 'implement' | 'fix' | 'review' | 'verify';
export type SessionRole = 'planner' | 'implement' | 'fix' | 'review' | 'verify';

export const MODEL_ALIASES = ['opus', 'sonnet', 'haiku'] as const;

export type ModelAlias = (typeof MODEL_ALIASES)[number];
export type RunTrigger =
  | 'start'
  | 'resume_restart'
  | 'resume_answer'
  | 'resume_block'
  | 'resume_fix'
  | 'retro';

export type CostSource = 'since_last' | 'delta' | 'first' | 'unknown';

export type TranscriptState = 'live' | 'hot' | 'archived' | 'missing';

export interface PlanContract {
  spec: string;
  acceptance: string;
  scope_in: string[];
  scope_out: string[];
  owned_paths: string[];
  defaults: string[];
  verify_cmd: string;
  topics: string[];
}

export interface PlanTaskInput {
  key: string;
  kind: TaskKind;
  title: string;
  depends_on: string[];
  contract: PlanContract;
}
