import { createCliHandle } from './cli.ts';
import type { QueryHandle, QueryRequest, SdkQueryFactory } from '../sessions.ts';

export function parseCodexEvent(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const event = JSON.parse(trimmed) as Record<string, unknown>;
    if (event['type'] === 'turn.completed') {
      const usage = (event['usage'] ?? {}) as Record<string, unknown>;
      return {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          costUSD: 0,
          inputTokens: Number(usage['input_tokens'] ?? 0),
          outputTokens: Number(usage['output_tokens'] ?? 0),
          cacheReadTokens: Number(usage['cached_input_tokens'] ?? 0),
          cacheWriteTokens: 0,
        },
      };
    }
    return event;
  } catch {
    return { type: 'assistant', message: { content: [{ type: 'text', text: trimmed }] } };
  }
}

export function createCodexQueryFactory(): SdkQueryFactory {
  return {
    query(request: QueryRequest): QueryHandle {
      const args = ['exec', '--json', '--sandbox', 'workspace-write'];
      if (request.model && !['opus', 'sonnet', 'haiku'].includes(request.model)) args.push('--model', request.model);
      args.push(request.prompt);
      return createCliHandle({ bin: 'codex', args, cwd: request.cwd ?? process.cwd(), signal: request.signal, parse: parseCodexEvent });
    },
  };
}
