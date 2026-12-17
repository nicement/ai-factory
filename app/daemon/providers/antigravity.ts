import { spawn } from 'node:child_process';
import type { QueryHandle, QueryRequest, SdkQueryFactory } from '../sessions.ts';

export function parseAntigravityEvent(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const event = JSON.parse(trimmed) as Record<string, unknown>;
    if (event['type'] === 'result') {
      const usage = (event['usage'] ?? {}) as Record<string, unknown>;
      const ok = event['status'] === 'SUCCESS';
      return {
        type: 'result',
        subtype: ok ? 'success' : 'error',
        session_id: event['conversation_id'] ?? null,
        modelUsage: {
          costUSD: 0,
          inputTokens: Number(usage['input_tokens'] ?? 0),
          outputTokens: Number(usage['output_tokens'] ?? 0),
          cacheReadTokens: Number(usage['cache_read_tokens'] ?? 0),
          cacheWriteTokens: 0,
        },
      };
    }
    if (event['type'] === 'step_update' && typeof event['text_delta'] === 'string') {
      return { type: 'assistant', message: { content: [{ type: 'text', text: event['text_delta'] }] } };
    }
    return event;
  } catch {
    return { type: 'assistant', message: { content: [{ type: 'text', text: trimmed }] } };
  }
}

export function createAntigravityQueryFactory(): SdkQueryFactory {
  return {
    query(request: QueryRequest): QueryHandle {
      const args = ['-p', request.prompt, '--output-format', 'stream-json', '--sandbox'];
      if (request.sessionId) args.push('--conversation', request.sessionId);
      const child = spawn('agy', args, { cwd: request.cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
      return {
        accountInfo: async () => ({ email: '', orgName: 'antigravity' }),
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
              const event = parseAntigravityEvent(line);
              if (event) yield event;
            }
          }
          const last = parseAntigravityEvent(buffer);
          if (last) yield last;
        },
      };
    },
  };
}
