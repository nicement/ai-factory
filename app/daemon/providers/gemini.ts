import { spawn } from 'node:child_process';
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
      args.push('-p', request.prompt);
      const child = spawn('gemini', args, { cwd: request.cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
      return {
        accountInfo: async () => ({ email: '', orgName: 'gemini' }),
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
              const event = parseGeminiEvent(line);
              if (event) yield event;
            }
          }
          const last = parseGeminiEvent(buffer);
          if (last) yield last;
        },
      };
    },
  };
}
