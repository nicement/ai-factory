import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { query as sdkQuery, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { SDKMessage, ModelUsage } from '@anthropic-ai/claude-agent-sdk';
import type {
  SdkQueryFactory,
  QueryHandle,
  QueryRequest,
  LoopDeps,
  ModelUsageLike,
} from './sessions.ts';
import { buildSdkToolGuard } from './sessions.ts';
import { DENIED_READ_PATTERNS } from './redact.ts';
import { buildGuardHooks, buildSessionSandbox, sessionEnv } from './guard.ts';
import { defaultViewPr } from './merge.ts';

export function flattenSdkModelUsage(record: Record<string, ModelUsage>): ModelUsageLike {
  let costUSD = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let thinkingTokens: number | undefined;
  for (const usage of Object.values(record)) {
    costUSD += usage.costUSD;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    cacheReadTokens += usage.cacheReadInputTokens;
    cacheWriteTokens += usage.cacheCreationInputTokens;
    if (usage.thinkingTokens !== undefined) {
      thinkingTokens = (thinkingTokens ?? 0) + usage.thinkingTokens;
    }
  }
  const out: ModelUsageLike = { costUSD, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  if (thinkingTokens !== undefined) out.thinkingTokens = thinkingTokens;
  return out;
}

export function normalizeSdkMessage(message: SDKMessage): unknown {
  if (typeof message !== 'object' || message === null) return message;
  const record = message as unknown as Record<string, unknown>;
  if (record['type'] !== 'result') return message;
  const modelUsage = record['modelUsage'];
  if (!modelUsage || typeof modelUsage !== 'object') return message;
  return {
    ...record,
    modelUsage: flattenSdkModelUsage(modelUsage as Record<string, ModelUsage>),
  };
}


const ack = async (): Promise<{ content: Array<{ type: 'text'; text: string }> }> => ({
  content: [{ type: 'text', text: 'recorded by factory daemon' }],
});

export function buildFactoryMcpServer(
  lookupDecisions?: (topic?: string) => string,
): ReturnType<typeof createSdkMcpServer> {
  const record = z.record(z.string(), z.unknown());
  return createSdkMcpServer({
    name: 'factory',
    version: '1.0.0',
    instructions:
      'Factory tools. The planner must call submit_plan, the reviewer must call submit_review. Record assumptions instead of asking questions.',
    tools: [
      tool('submit_plan', 'Submit the plan for owner approval', {
        deliverable: z.enum(['code', 'report']).default('code'),
        summary: z.string(),
        decisions: z.array(record).default([]),
        tasks: z.array(record),
      }, ack),
      tool('submit_review', 'Submit the review verdict', {
        verdict: z.enum(['pass', 'changes']),
        findings: z.array(record).default([]),
        assumptions: z.array(record).default([]),
      }, ack),
      tool('record_assumption', 'Record a reversible assumption', {
        topic: z.string(),
        choice: z.string(),
        rationale: z.string().optional(),
      }, ack),
      tool('block', 'Report a blocking question for the owner', {
        topic: z.string(),
        detail: z.string(),
        options: z.string().optional(),
      }, ack),
      tool('propose_knowledge', 'Propose reusable knowledge', {
        scope: z.enum(['global', 'repo']).optional(),
        title: z.string(),
        body: z.string(),
      }, ack),
      tool('lookup_decisions', 'Look up owner rules and past decisions of this goal and repository', {
        topic: z.string().optional(),
      }, async ({ topic }) => ({
        content: [{ type: 'text', text: lookupDecisions?.(topic) ?? 'No decisions are recorded for this goal or repository.' }],
      })),
      tool('resolve_blocks', 'Resolve open blocks', {}, ack),
      tool('escalate_to_human', 'Escalate to the owner', {
        reason: z.string().optional(),
      }, ack),
      tool('master_decision', 'Master triage decision for a stalled goal', {
        action: z.enum(['retry', 'ask_human']),
        instruction: z.string().optional(),
        question: z.string().optional(),
      }, ack),
      tool('report_progress', 'Report progress', {
        message: z.string().optional(),
      }, ack),
      tool('attach_artifact', 'Attach an artifact', {
        kind: z.string().optional(),
        ref: z.string().optional(),
        note: z.string().optional(),
      }, ack),
    ],
  });
}

export function createSdkQueryFactory(): SdkQueryFactory {
  return {
    query(request: QueryRequest): QueryHandle {
      const cwd = request.cwd ?? process.cwd();
      const guard = buildSdkToolGuard(cwd);
      const canUseTool = request.canUseTool ?? guard.canUseTool;
      const abortController = new AbortController();
      if (request.signal?.aborted) abortController.abort();
      request.signal?.addEventListener('abort', () => abortController.abort(), { once: true });
      const sdkHandle = sdkQuery({
        prompt: request.prompt,
        options: {
          cwd,
          env: sessionEnv(),
          resume: request.sessionId,
          abortController,
          ...(request.maxBudgetUsd !== undefined ? { maxBudgetUsd: request.maxBudgetUsd } : {}),
          ...(request.model ? { model: request.model } : {}),
          allowedTools: [...(request.allowedTools ?? guard.allowedTools)],
          mcpServers: { factory: buildFactoryMcpServer(request.lookupDecisions) },
          settingSources: ['project'],
          strictMcpConfig: true,
          disallowedTools: DENIED_READ_PATTERNS.filter((pattern) => !pattern.startsWith('Read(/')),
          hooks: buildGuardHooks(canUseTool),
          sandbox: buildSessionSandbox(cwd),
          canUseTool: async (toolName, input) => canUseTool(toolName, input as unknown),
        },
      });
      return {
        accountInfo: () => sdkHandle.accountInfo(),
        async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
          for await (const message of sdkHandle) {
            yield normalizeSdkMessage(message);
          }
        },
      };
    },
  };
}

export function buildProductionLoopDeps(
  db: DatabaseSync,
  env: Record<string, string | undefined> = process.env,
): LoopDeps | null {
  const account = db
    .prepare(
      `SELECT a.id AS claudeAccountId, a.email, a.org_name AS orgName
         FROM claude_accounts a JOIN factories f ON f.expected_account_id = a.id
        ORDER BY f.id ASC LIMIT 1`,
    )
    .get() as { claudeAccountId: number; email: string; orgName: string } | undefined;
  if (!account) return null;
  const repoRoot = env['FACTORY_REPO_ROOT'] ?? process.cwd();
  const workRoot = env['FACTORY_WORK_ROOT'] ?? path.join(process.cwd(), 'data', 'worktrees');
  return {
    sdk: createSdkQueryFactory(),
    repoRoot,
    workRoot,
    viewPr: defaultViewPr,
    transcriptsDir:
      env['FACTORY_TRANSCRIPTS_DIR'] ?? path.join(process.cwd(), 'data', 'transcripts'),
    expectedAccount: {
      email: account.email,
      orgName: account.orgName,
      claudeAccountId: account.claudeAccountId,
    },
  };
}
