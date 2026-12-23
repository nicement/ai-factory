import { z } from 'zod';

const record = z.record(z.string(), z.unknown());

export interface FactoryToolDefinition {
  name: string;
  description: string;
  shape: z.ZodRawShape;
}

export const FACTORY_TOOL_ACK = 'recorded by factory daemon';
export const NO_DECISIONS_TEXT = 'No decisions are recorded for this goal or repository.';
export const FACTORY_TOOL_INSTRUCTIONS =
  'Factory tools. The planner must call submit_plan, the reviewer must call submit_review. Record assumptions instead of asking questions.';

export const FACTORY_TOOL_DEFINITIONS: readonly FactoryToolDefinition[] = [
  {
    name: 'submit_plan',
    description: 'Submit the plan for owner approval',
    shape: {
      deliverable: z.enum(['code', 'report']).default('code'),
      summary: z.string(),
      decisions: z.array(record).default([]),
      tasks: z.array(record),
    },
  },
  {
    name: 'submit_review',
    description: 'Submit the review verdict',
    shape: {
      verdict: z.enum(['pass', 'changes']),
      findings: z.array(record).default([]),
      assumptions: z.array(record).default([]),
    },
  },
  {
    name: 'record_assumption',
    description: 'Record a reversible assumption',
    shape: { topic: z.string(), choice: z.string(), rationale: z.string().optional() },
  },
  {
    name: 'block',
    description: 'Report a blocking question for the owner',
    shape: { topic: z.string(), detail: z.string(), options: z.string().optional() },
  },
  {
    name: 'propose_knowledge',
    description: 'Propose reusable knowledge',
    shape: { scope: z.enum(['global', 'repo']).optional(), title: z.string(), body: z.string() },
  },
  {
    name: 'lookup_decisions',
    description: 'Look up owner rules and past decisions of this goal and repository',
    shape: { topic: z.string().optional() },
  },
  { name: 'resolve_blocks', description: 'Resolve open blocks', shape: {} },
  {
    name: 'escalate_to_human',
    description: 'Escalate to the owner',
    shape: { reason: z.string().optional() },
  },
  {
    name: 'master_decision',
    description: 'Master triage decision for a stalled goal',
    shape: {
      action: z.enum(['retry', 'ask_human']),
      instruction: z.string().optional(),
      question: z.string().optional(),
    },
  },
  { name: 'report_progress', description: 'Report progress', shape: { message: z.string().optional() } },
  {
    name: 'attach_artifact',
    description: 'Attach an artifact',
    shape: { kind: z.string().optional(), ref: z.string().optional(), note: z.string().optional() },
  },
];
