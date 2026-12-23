import readline from 'node:readline';
import { z } from 'zod';
import { openDatabase } from '../shared/db.ts';
import {
  FACTORY_TOOL_ACK,
  FACTORY_TOOL_DEFINITIONS,
  FACTORY_TOOL_INSTRUCTIONS,
  NO_DECISIONS_TEXT,
} from './factory_tools.ts';
import { answerDecisionLookup } from './questions.ts';
import { redact } from './redact.ts';

const dbPath = process.env['FACTORY_DB_PATH'];
const goalId = Number(process.env['FACTORY_GOAL_ID']);

function lookup(topic: string | undefined): string {
  if (!dbPath || !Number.isInteger(goalId)) return NO_DECISIONS_TEXT;
  const db = openDatabase(dbPath);
  try {
    return redact(answerDecisionLookup(db, goalId, topic)).text;
  } finally {
    db.close();
  }
}

function callTool(params: Record<string, unknown>): { text: string; isError: boolean } {
  const definition = FACTORY_TOOL_DEFINITIONS.find((tool) => tool.name === params['name']);
  if (!definition) return { text: `unknown tool: ${String(params['name'])}`, isError: true };
  const parsed = z.object(definition.shape).safeParse(params['arguments'] ?? {});
  if (!parsed.success) return { text: `invalid input: ${z.prettifyError(parsed.error)}`, isError: true };
  if (definition.name !== 'lookup_decisions') return { text: FACTORY_TOOL_ACK, isError: false };
  const topic = parsed.data['topic'];
  return { text: lookup(typeof topic === 'string' ? topic : undefined), isError: false };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = msg['id'];
  if (id === undefined || id === null) return;
  const params = (msg['params'] ?? {}) as Record<string, unknown>;
  const reply = (result: unknown): void => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  };
  if (msg['method'] === 'initialize') {
    reply({
      protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'factory', version: '1.0.0' },
      instructions: FACTORY_TOOL_INSTRUCTIONS,
    });
  } else if (msg['method'] === 'tools/list') {
    reply({
      tools: FACTORY_TOOL_DEFINITIONS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: z.toJSONSchema(z.object(tool.shape), { io: 'input' }),
      })),
    });
  } else if (msg['method'] === 'tools/call') {
    let result: { text: string; isError: boolean };
    try {
      result = callTool(params);
    } catch (err) {
      result = { text: err instanceof Error ? err.message : 'tool failed', isError: true };
    }
    reply({ content: [{ type: 'text', text: result.text }], isError: result.isError });
  } else {
    reply({});
  }
});
