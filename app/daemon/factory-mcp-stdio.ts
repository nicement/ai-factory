import readline from 'node:readline';

const tools = [
  'submit_plan',
  'submit_review',
  'record_assumption',
  'block',
  'propose_knowledge',
  'lookup_decisions',
  'resolve_blocks',
  'escalate_to_human',
  'master_decision',
  'report_progress',
  'attach_artifact',
];

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = msg['id'] ?? null;
  const method = String(msg['method'] ?? '');
  const reply = (result: unknown) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  };
  if (method === 'initialize') {
    reply({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'factory', version: '1.0.0' },
    });
  } else if (method === 'tools/list') {
    reply({
      tools: tools.map((name) => ({
        name,
        description: 'Factory tool ' + name,
        inputSchema: { type: 'object', properties: {}, additionalProperties: true },
      })),
    });
  } else if (method === 'tools/call') {
    reply({ content: [{ type: 'text', text: 'recorded by factory daemon' }] });
  } else if (id !== null) {
    reply({});
  }
});
