import { spawn } from 'node:child_process';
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
      const args = ['exec', '--json', '--sandbox', 'workspace-write', '--ask-for-approval', 'never'];
      if (request.model && !['opus', 'sonnet', 'haiku'].includes(request.model)) args.push('--model', request.model);
      args.push(request.prompt);
      const child = spawn('codex', args, { cwd: request.cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
      return {
        accountInfo: async () => ({ email: '', orgName: 'codex' }),
        async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
          child.stderr.on('data', (chunk: Buffer) => {
            const text = String(chunk).trim();
            if (text) process.stderr.write(text + '\n');
          });
          let buffer = '';
          for await (const chunk of child.stdout) {
            buffer += String(chunk);
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const event = parseCodexEvent(line);
              if (event) yield event;
            }
          }
          const last = parseCodexEvent(buffer);
          if (last) yield last;
        },
      };
    },
  };
}
