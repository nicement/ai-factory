import type { DatabaseSync } from 'node:sqlite';
import { REDACTION_RULES_VERSION, redact } from './redact.ts';

export interface StoredMessageInput {
  type: string;
  subtype?: string;
  toolName?: string;
  toolUseId?: string;
  isError?: boolean;

  body: unknown;
}

export interface StoredMessage {
  id: number;
  redactions: number;
  kinds: string[];
}

export function storeRunMessage(
  db: DatabaseSync,
  runId: number,
  seq: number,
  input: StoredMessageInput,
  knownSecrets: ReadonlyArray<{ name: string; value: string }> = [],
): StoredMessage {
  const raw = JSON.stringify(input.body ?? null);
  const redacted = redact(raw, knownSecrets);
  const preview = redacted.text.slice(0, 300);
  const row = db
    .prepare(
      `INSERT INTO run_messages
         (run_id, seq, type, subtype, tool_name, tool_use_id, is_error,
          bytes_raw, redactions, redaction_kinds, preview, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      seq,
      input.type,
      input.subtype ?? null,
      input.toolName ?? null,
      input.toolUseId ?? null,
      input.isError ? 1 : 0,
      Buffer.byteLength(redacted.text, 'utf-8'),
      redacted.redactions,
      JSON.stringify(redacted.kinds),
      preview,
      redacted.text,
    );
  return { id: Number(row.lastInsertRowid), redactions: redacted.redactions, kinds: redacted.kinds };
}

export function markRunHot(db: DatabaseSync, runId: number): void {
  db.prepare(
    `UPDATE runs SET transcript_state = 'hot' WHERE id = ? AND transcript_state = 'live'`,
  ).run(runId);
}

export function archiveRun(_db: DatabaseSync, _runId: number): { ok: boolean; reason: string } {
  return { ok: false, reason: 'm3_todo' };
}

export function listRunMessages(
  db: DatabaseSync,
  runId: number,
  afterSeq: number = -1,
  limit: number = 200,
): Array<{
  seq: number;
  type: string;
  subtype: string | null;
  tool_name: string | null;
  preview: string | null;
  redactions: number;
  bytes_raw: number;
}> {
  return db
    .prepare(
      `SELECT seq, type, subtype, tool_name, preview, redactions, bytes_raw
         FROM run_messages WHERE run_id = ? AND seq > ?
        ORDER BY seq ASC LIMIT ?`,
    )
    .all(runId, afterSeq, limit) as Array<{
    seq: number;
    type: string;
    subtype: string | null;
    tool_name: string | null;
    preview: string | null;
    redactions: number;
    bytes_raw: number;
  }>;
}

export { REDACTION_RULES_VERSION };
