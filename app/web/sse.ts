import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { getAttention } from './api.ts';

export const SSE_POLL_MS = 1000;

export function writeSseEvent(
  res: ServerResponse,
  event: string,
  id: number | null,
  data: unknown,
): void {
  if (id !== null) res.write(`id: ${id}\n`);
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export function handleStream(
  db: DatabaseSync,
  res: ServerResponse,
  after: number,
  pollMs = SSE_POLL_MS,
): () => void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  let lastId = after;
  let lastTotal = -1;
  const sendAttention = (): void => {
    const attention = getAttention(db);
    if (attention.total !== lastTotal) {
      lastTotal = attention.total;
      writeSseEvent(res, 'attention', null, attention);
    }
  };
  sendAttention();
  const timer = setInterval(() => {
    const rows = db
      .prepare(
        `SELECT id, ts, actor_type, operator_id, run_id, factory_id, goal_id, kind, message, data
           FROM events WHERE id > ? ORDER BY id ASC LIMIT 100`,
      )
      .all(lastId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = row['id'] as number;
      if (id > lastId) lastId = id;
      writeSseEvent(res, 'event', id, row);
    }
    sendAttention();
  }, pollMs);
  timer.unref();
  return () => clearInterval(timer);
}
