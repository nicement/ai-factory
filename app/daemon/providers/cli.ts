import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redact } from '../redact.ts';
import type { QueryHandle } from '../sessions.ts';

const STDERR_KEEP_CHARS = 500;

export function cliEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:FACTORY_|GH_TOKEN|GITHUB_TOKEN|CLAUDE_|ANTHROPIC_)/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export function createCliHandle(input: {
  bin: string;
  args: string[];
  cwd: string;
  signal?: AbortSignal;
  parse: (line: string) => unknown | null;
}): QueryHandle {
  const child = spawn(input.bin, input.args, {
    cwd: input.cwd,
    env: cliEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stop = (): void => {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  };
  if (input.signal?.aborted) stop();
  input.signal?.addEventListener('abort', stop, { once: true });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    const text = String(chunk);
    stderr = (stderr + text).slice(-STDERR_KEEP_CHARS * 4);
    if (text.trim()) process.stderr.write(`${redact(text.trim()).text}\n`);
  });
  const finished = new Promise<Error | null>((resolve) => {
    child.once('error', (err) => resolve(new Error(`${input.bin} failed to start: ${err.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve(null);
        return;
      }
      const detail = redact(stderr.trim()).text.slice(-STDERR_KEEP_CHARS);
      resolve(new Error(`${input.bin} exited with ${code ?? signal}${detail ? `: ${detail}` : ''}`));
    });
  });
  return {
    accountInfo: async () => ({ email: '', orgName: input.bin }),
    async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      for await (const chunk of child.stdout) {
        buffer += decoder.write(chunk as Buffer);
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const event = input.parse(line);
          if (event) yield event;
        }
      }
      const last = input.parse(buffer + decoder.end());
      if (last) yield last;
      const failure = await finished;
      if (failure) throw failure;
    },
  };
}
