import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCliHandle } from './cli.ts';
import type { FactoryContext, QueryHandle, QueryRequest, SdkQueryFactory } from '../sessions.ts';

const MCP_SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'factory-mcp-stdio.ts');

function assistant(block: Record<string, unknown>): unknown {
  return { type: 'assistant', message: { content: [block] } };
}

function parseItem(event: Record<string, unknown>): unknown {
  const item = (event['item'] ?? {}) as Record<string, unknown>;
  if (item['type'] === 'agent_message' && typeof item['text'] === 'string') {
    return assistant({ type: 'text', text: item['text'] });
  }
  const result = item['result'] as { isError?: boolean; is_error?: boolean } | null | undefined;
  if (
    item['type'] === 'mcp_tool_call' &&
    item['server'] === 'factory' &&
    item['status'] === 'completed' &&
    !result?.isError &&
    !result?.is_error
  ) {
    return assistant({
      type: 'tool_use',
      id: item['id'],
      name: `mcp__factory__${String(item['tool'])}`,
      input: item['arguments'] ?? {},
    });
  }
  return event;
}

export function parseCodexEvent(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return assistant({ type: 'text', text: trimmed });
  }
  if (event['type'] === 'thread.started') {
    return { type: 'system', subtype: 'init', session_id: event['thread_id'] };
  }
  if (event['type'] === 'item.completed') return parseItem(event);
  if (event['type'] === 'turn.failed') {
    const error = (event['error'] ?? {}) as Record<string, unknown>;
    return { type: 'result', subtype: 'error_during_execution', is_error: true, result: String(error['message'] ?? 'turn failed') };
  }
  if (event['type'] === 'turn.completed') {
    const usage = (event['usage'] ?? {}) as Record<string, unknown>;
    return {
      type: 'result',
      subtype: 'success',
      usage_is_cumulative: true,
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
}

export function createCodexParser(): (line: string) => unknown | null {
  let lastText = '';
  return (line) => {
    const event = parseCodexEvent(line) as Record<string, unknown> | null;
    if (event?.['type'] === 'assistant') {
      const message = event['message'] as { content: Array<Record<string, unknown>> };
      const text = message.content[0]?.['text'];
      if (typeof text === 'string') lastText = text;
    }
    if (event?.['type'] === 'result' && event['result'] === undefined) return { ...event, result: lastText };
    return event;
  };
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

function mcpConfig(context: FactoryContext): string[] {
  const settings: Array<[string, string]> = [
    ['mcp_servers.factory.command', JSON.stringify(process.execPath)],
    ['mcp_servers.factory.args', JSON.stringify([MCP_SERVER])],
    ['mcp_servers.factory.env.FACTORY_DB_PATH', JSON.stringify(context.dbPath)],
    ['mcp_servers.factory.env.FACTORY_GOAL_ID', JSON.stringify(String(context.goalId))],
    ['mcp_servers.factory.default_tools_approval_mode', '"approve"'],
  ];
  return settings.flatMap(([key, value]) => ['-c', `${key}=${value}`]);
}

export function buildCodexArgs(request: QueryRequest): string[] {
  const args = request.sessionId ? ['exec', 'resume', '--json'] : ['exec', '--json'];
  args.push('-c', `sandbox_mode="${request.readOnly ? 'read-only' : 'workspace-write'}"`, '-c', 'approval_policy="never"');
  if (request.factoryContext) args.push(...mcpConfig(request.factoryContext));
  if (request.model && !['opus', 'sonnet', 'haiku'].includes(request.model)) args.push('--model', request.model);
  if (!request.sessionId) {
    for (const file of request.attachmentFiles ?? []) if (IMAGE_FILE.test(file)) args.push('--image', file);
  }
  args.push('--');
  if (request.sessionId) args.push(request.sessionId);
  args.push(request.prompt);
  return args;
}

export function createCodexQueryFactory(): SdkQueryFactory {
  return {
    query(request: QueryRequest): QueryHandle {
      return createCliHandle({
        bin: 'codex',
        args: buildCodexArgs(request),
        cwd: request.cwd ?? process.cwd(),
        signal: request.signal,
        parse: createCodexParser(),
      });
    },
  };
}
