import { createCliHandle } from './cli.ts';
import type { QueryHandle, QueryRequest, SdkQueryFactory } from '../sessions.ts';

export function parseGeminiEvent(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const event = JSON.parse(trimmed) as Record<string, unknown>;
    if (event['type'] === 'result') {
      const stats = (event['stats'] ?? {}) as Record<string, unknown>;
      return {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          costUSD: 0,
          inputTokens: Number(stats['input_tokens'] ?? 0),
          outputTokens: Number(stats['output_tokens'] ?? 0),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    }
    return event;
  } catch {
    return { type: 'assistant', message: { content: [{ type: 'text', text: trimmed }] } };
  }
}

export function createGeminiQueryFactory(): SdkQueryFactory {
  return {
    query(request: QueryRequest): QueryHandle {
      const args = ['--output-format', 'stream-json', '--approval-mode', 'auto_edit'];
      if (request.model && !['opus', 'sonnet', 'haiku'].includes(request.model)) args.push('--model', request.model);
      if (request.attachmentDir) args.push('--include-directories', request.attachmentDir);
      args.push('-p', request.prompt);
      return createCliHandle({ bin: 'gemini', args, cwd: request.cwd ?? process.cwd(), signal: request.signal, parse: parseGeminiEvent });
    },
  };
}
