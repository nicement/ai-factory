import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export interface UpdateInfo {
  behind: number;
  latest_tag: string | null;
  current_tag: string | null;
}
const STATUS_CACHE_MS = 60000;
const execFileAsync = promisify(execFile);

async function commandOutput(command: string, args: string[], timeout: number): Promise<string> {
  const { stdout } = await execFileAsync(command, args, { timeout });
  return stdout.trim();
}

function backgroundValue<T>(initial: T, load: () => Promise<T>): () => T {
  let value = initial;
  let loadedAt = 0;
  let loading = false;
  return () => {
    if (!loading && Date.now() - loadedAt >= STATUS_CACHE_MS) {
      loading = true;
      load()
        .then((next) => {
          value = next;
        })
        .catch(() => {})
        .finally(() => {
          loadedAt = Date.now();
          loading = false;
        });
    }
    return value;
  };
}

export const updateInfo = backgroundValue<UpdateInfo>(
  { behind: 0, latest_tag: null, current_tag: null },
  async () => {
    await commandOutput('git', ['fetch', '--quiet', '--tags', 'origin'], 15000).catch(() => '');
    const latest = (await commandOutput('git', ['tag', '--list', 'v*', '--sort=-v:refname'], 5000)).split('\n')[0] || null;
    const current = await commandOutput('git', ['describe', '--tags', '--abbrev=0'], 5000).catch(() => '');
    const behind = latest ? Number(await commandOutput('git', ['rev-list', '--count', `HEAD..${latest}`], 5000)) || 0 : 0;
    return { behind, latest_tag: latest, current_tag: current || null };
  },
);

export const githubAccount = backgroundValue<string | null>(null, async () =>
  (await commandOutput('gh', ['api', 'user', '--jq', '.login'], 5000)) || null,
);

import { withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL } from '../shared/db.ts';
import { archiveEligibleRuns, readArchivedRun, transcriptQuota } from '../daemon/archive.ts';
import {
  accountMaxConcurrency,
  countActiveRuns,
  enabledFactoryIds,
  isFactory2Enabled,
} from '../daemon/expansion.ts';
import type { ApiResult } from './helpers.ts';
import { withRunLiveness } from '../shared/liveness.ts';
import { validDateParam, ok, fail, asRecord, reqString, optNumber, optInt, queryInt, humanEvent, daysUntilExpiry } from './helpers.ts';

export function getAttention(db: DatabaseSync): {
  total: number;
  plan_approval: number;
  question: number;
  block: number;
  merge_ready: number;
  warning: number;
  knowledge: number;
  oldest_open_at: string | null;
} {
  const counts = db
    .prepare(
      `SELECT kind, COUNT(*) AS c FROM human_requests WHERE status = 'open' GROUP BY kind`,
    )
    .all() as Array<{ kind: string; c: number }>;
  const byKind: Record<string, number> = {};
  for (const row of counts) byKind[row.kind] = row.c;
  const blockRow = db
    .prepare(`SELECT COUNT(*) AS c FROM blocks WHERE status = 'open'`)
    .get() as { c: number };
  const knowledgeRow = db
    .prepare(`SELECT COUNT(*) AS c FROM knowledge WHERE status = 'proposed'`)
    .get() as { c: number };
  const oldest = db
    .prepare(
      `SELECT MIN(created_at) AS t FROM (
         SELECT created_at FROM human_requests WHERE status = 'open'
         UNION ALL SELECT created_at FROM blocks WHERE status = 'open'
       )`,
    )
    .get() as { t: string | null };
  const total =
    (byKind['plan_approval'] ?? 0) +
    (byKind['question'] ?? 0) +
    blockRow.c +
    (byKind['merge_ready'] ?? 0) +
    (byKind['account_mismatch'] ?? 0);
  return {
    total,
    plan_approval: byKind['plan_approval'] ?? 0,
    question: byKind['question'] ?? 0,
    block: blockRow.c,
    merge_ready: byKind['merge_ready'] ?? 0,
    warning: byKind['account_mismatch'] ?? 0,
    knowledge: knowledgeRow.c,
    oldest_open_at: oldest.t,
  };
}

export function getOverview(db: DatabaseSync, transcriptsDir?: string): ApiResult {
  const attention = getAttention(db);
  const quota = transcriptsDir ? transcriptQuota(db, transcriptsDir) : null;
  const account = {
    max_concurrency: accountMaxConcurrency(db),
    active_runs: countActiveRuns(db),
    factory2_enabled: isFactory2Enabled(db),
  };
  const factories = db
    .prepare(
      `SELECT f.id, f.label, f.status, f.max_concurrency, f.daily_budget_usd, f.heartbeat_at,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN (${ACTIVE_GOAL_STATUS_SQL})) AS active_goals,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.factory_id = f.id
                AND date(r.started_at, 'localtime') = date('now', 'localtime')) AS today_cost_usd
         FROM factories f ORDER BY f.id`,
    )
    .all() as Array<Record<string, unknown>>;
  const accounts = db
    .prepare(
      `SELECT id, display_name, email, limit_status, limited_until, login_expires_at,
              (SELECT COUNT(*) FROM runs r WHERE r.claude_account_id = claude_accounts.id
                AND date(r.started_at, 'localtime') = date('now', 'localtime')) AS runs_today
         FROM claude_accounts ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const account of accounts) {
    account['login_expires_in_days'] = daysUntilExpiry(account['login_expires_at'] as string | null);
  }
  const goalCounts = db
    .prepare(`SELECT status, COUNT(*) AS c FROM goals GROUP BY status`)
    .all() as Array<{ status: string; c: number }>;
  const goalsByStatus: Record<string, number> = {};
  for (const row of goalCounts) goalsByStatus[row.status] = row.c;
  const oldestMinutes =
    attention.oldest_open_at === null
      ? null
      : Math.max(
          0,
          Math.floor(
            (Date.now() - Date.parse(`${attention.oldest_open_at}Z`.replace(' ', 'T'))) / 60000,
          ),
        );
  const activeRuns = db
    .prepare(
      `SELECT r.id, r.role, r.model, r.factory_id, r.started_at, r.goal_id, g.title AS goal_title,
              (SELECT m.tool_name FROM run_messages m WHERE m.run_id = r.id AND m.tool_name IS NOT NULL ORDER BY m.seq DESC LIMIT 1) AS last_tool,
              (SELECT substr(m.preview, 1, 120) FROM run_messages m WHERE m.run_id = r.id ORDER BY m.seq DESC LIMIT 1) AS last_preview,
              (SELECT MAX(m.ts) FROM run_messages m WHERE m.run_id = r.id) AS last_at
         FROM runs r LEFT JOIN goals g ON g.id = r.goal_id
        WHERE r.ended_at IS NULL ORDER BY r.started_at ASC`,
    )
    .all();
  const todayCost = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS c, COUNT(*) AS runs FROM runs WHERE date(started_at, 'localtime') = date('now', 'localtime')`,
    )
    .get() as { c: number; runs: number };
  const pendingAssumptions = { c: 0 };
  const pendingComments = db
    .prepare(
      `SELECT COUNT(*) AS c FROM goal_comments WHERE author = 'human' AND answered_at IS NULL`,
    )
    .get() as { c: number };
  let fleet: unknown[] = [];
  try {
    fleet = db
      .prepare(
        `SELECT g.id, g.title, g.status, g.factory_id, g.created_at,
                (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.goal_id = g.id) AS cost_usd,
                (SELECT body FROM goal_messages m WHERE m.goal_id = g.id ORDER BY m.id DESC LIMIT 1) AS last_message,
                (SELECT author FROM goal_messages m WHERE m.goal_id = g.id ORDER BY m.id DESC LIMIT 1) AS last_author,
                (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.status = 'done') AS tasks_done,
                (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id) AS tasks_total,
                (SELECT state FROM pr_checks p WHERE p.goal_id = g.id) AS pr_state,
                (SELECT COUNT(*) FROM human_requests hr WHERE hr.goal_id = g.id AND hr.kind = 'question') AS human_questions,
                (SELECT COUNT(*) FROM events e WHERE e.goal_id = g.id AND e.kind = 'master_triage') AS master_resolved,
                EXISTS (SELECT 1 FROM plans pl WHERE pl.goal_id = g.id AND pl.status = 'approved') AS plan_approved
           FROM goals g
          ORDER BY CASE WHEN g.status IN ('done', 'cancelled') THEN 1 ELSE 0 END, g.id DESC LIMIT 20`,
      )
      .all();
  } catch (err) {
    console.log(`fleet query failed: ${err instanceof Error ? err.message : String(err)}`);
    fleet = [];
  }
  return ok({
    github_account: githubAccount(),
    update_info: updateInfo(),
    fleet,
    active_runs: withRunLiveness(activeRuns as Array<Record<string, unknown>>),
    today_cost_usd: todayCost.c,
    today_runs: todayCost.runs,
    pending_assumptions: pendingAssumptions.c,
    pending_comments: pendingComments.c,
    attention,
    oldest_open_minutes: oldestMinutes,
    transcript_quota: quota,
    account,
    factories,
    accounts,
    goals_by_status: goalsByStatus,
  });
}

export interface InboxItem {
  source: string;
  id: number;
  kind: string;
  goal_id: number | null;
  title: string;
  prompt: string;
  created_at: string;
  plan_id: number | null;
  block_id: number | null;
  status: string;
  preview_id?: number | null;
}

export function listInbox(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const kind = query['kind'];
  const limit = Math.min(Math.max(queryInt(query, 'limit', 100), 1), 500);
  const items: InboxItem[] = [];
  if (!kind || kind === 'plan_approval' || kind === 'question' || kind === 'merge_ready' || kind === 'account_mismatch') {
    const rows = db
      .prepare(
        `SELECT hr.id, hr.kind, hr.goal_id, hr.prompt, hr.created_at, hr.plan_id, hr.block_id, hr.status,
                g.title AS goal_title,
                (SELECT p.id FROM goal_previews p WHERE p.goal_id = hr.goal_id ORDER BY p.changed DESC, p.id LIMIT 1) AS preview_id
           FROM human_requests hr LEFT JOIN goals g ON g.id = hr.goal_id
          WHERE hr.status = 'open' ORDER BY hr.created_at ASC`,
      )
      .all() as Array<{
      id: number;
      kind: string;
      goal_id: number | null;
      prompt: string;
      created_at: string;
      plan_id: number | null;
      block_id: number | null;
      status: string;
      goal_title: string | null;
      preview_id: number | null;
    }>;
    for (const row of rows) {
      if (kind && row.kind !== kind) continue;
      items.push({
        source: 'request',
        id: row.id,
        kind: row.kind,
        goal_id: row.goal_id,
        title: row.goal_title ?? `goal ${row.goal_id ?? ''}`,
        prompt: row.prompt,
        created_at: row.created_at,
        plan_id: row.plan_id,
        block_id: row.block_id,
        status: row.status,
        preview_id: row.kind === 'merge_ready' ? row.preview_id : null,
      });
    }
  }
  if (!kind || kind === 'block') {
    const rows = db
      .prepare(
        `SELECT b.id, b.goal_id, b.topic, b.detail, b.created_at, g.title AS goal_title
           FROM blocks b LEFT JOIN goals g ON g.id = b.goal_id
          WHERE b.status = 'open' ORDER BY b.created_at ASC`,
      )
      .all() as Array<{
      id: number;
      goal_id: number;
      topic: string;
      detail: string;
      created_at: string;
      goal_title: string | null;
    }>;
    for (const row of rows) {
      items.push({
        source: 'block',
        id: row.id,
        kind: 'block',
        goal_id: row.goal_id,
        title: row.goal_title ?? `goal ${row.goal_id}`,
        prompt: `${row.topic}: ${row.detail}`,
        created_at: row.created_at,
        plan_id: null,
        block_id: row.id,
        status: 'open',
      });
    }
  }
  items.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  const requestCounts = db
    .prepare(
      `SELECT kind, COUNT(*) AS c FROM human_requests WHERE status = 'open' GROUP BY kind`,
    )
    .all() as Array<{ kind: string; c: number }>;
  const byKind: Record<string, number> = {};
  for (const row of requestCounts) byKind[row.kind] = row.c;
  const blockCount = db
    .prepare(`SELECT COUNT(*) AS c FROM blocks WHERE status = 'open'`)
    .get() as { c: number };
  const counts = {
    total:
      (byKind['plan_approval'] ?? 0) +
      (byKind['question'] ?? 0) +
      blockCount.c +
      (byKind['merge_ready'] ?? 0) +
      (byKind['account_mismatch'] ?? 0),
    plan_approval: byKind['plan_approval'] ?? 0,
    question: byKind['question'] ?? 0,
    block: blockCount.c,
    merge_ready: byKind['merge_ready'] ?? 0,
    account_mismatch: byKind['account_mismatch'] ?? 0,
  };
  return ok({ items: items.slice(0, limit), total: items.length, counts });
}

export function listFactories(db: DatabaseSync): ApiResult {
  const enabled = new Set(enabledFactoryIds(db));
  const rows = db
    .prepare(
      `SELECT f.id, f.label, f.status, f.max_concurrency, f.daily_budget_usd, f.heartbeat_at,
              f.expected_account_id,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN (${ACTIVE_GOAL_STATUS_SQL})) AS active_goals,
              (SELECT COUNT(*) FROM runs r WHERE r.factory_id = f.id AND r.ended_at IS NULL) AS active_runs,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.factory_id = f.id
                AND date(r.started_at, 'localtime') = date('now', 'localtime')) AS today_cost_usd
         FROM factories f ORDER BY f.id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) row['enabled'] = enabled.has(String(row['id']));
  return ok({ factories: rows });
}

export function patchFactory(
  db: DatabaseSync,
  factoryId: string,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM factories WHERE id = ?`).get(factoryId);
  if (!exists) return fail(404, 'factory not found');
  const label = reqString(record, 'label');
  const status = reqString(record, 'status');
  const maxConcurrency = optInt(record, 'max_concurrency');
  const budget = optNumber(record, 'daily_budget_usd');
  const validStatus = ['idle', 'running', 'paused', 'limited', 'offline'];
  if (status !== null && !validStatus.includes(status)) return fail(400, 'invalid status');
  if (label !== null) db.prepare(`UPDATE factories SET label = ? WHERE id = ?`).run(label, factoryId);
  if (status !== null) {
    db.prepare(`UPDATE factories SET status = ? WHERE id = ?`).run(status, factoryId);
  }
  if (maxConcurrency !== null) {
    db.prepare(`UPDATE factories SET max_concurrency = ? WHERE id = ?`).run(maxConcurrency, factoryId);
  }
  if (budget !== null) {
    db.prepare(`UPDATE factories SET daily_budget_usd = ? WHERE id = ?`).run(budget, factoryId);
  }
  db.prepare(`UPDATE factories SET updated_at = datetime('now') WHERE id = ?`).run(factoryId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'factory_update',
    message: `factory ${factoryId} updated`,
  });
  return ok({ factory_id: factoryId });
}

export function factoryControl(
  db: DatabaseSync,
  factoryId: string,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const action = reqString(record, 'action');
  const valid = ['pause', 'resume', 'stop'];
  if (!action || !valid.includes(action)) return fail(400, 'action must be pause, resume or stop');
  const exists = db.prepare(`SELECT id FROM factories WHERE id = ?`).get(factoryId);
  if (!exists) return fail(404, 'factory not found');
  const row = db
    .prepare(
      `INSERT INTO controls (factory_id, action, payload, requested_by) VALUES (?, ?, ?, ?)`,
    )
    .run(factoryId, action === 'stop' ? 'cancel' : action, null, operatorId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'factory_control',
    message: `factory ${factoryId} control ${action}`,
  });
  return ok({ control_id: Number(row.lastInsertRowid) }, 201);
}

export function getRun(db: DatabaseSync, runId: number): ApiResult {
  const row = db
    .prepare(
      `SELECT r.id, r.session_id, r.goal_id, g.title AS goal_title, r.task_id, r.role,
              r.factory_id, r.claude_account_id, a.display_name AS account_name,
              r.trigger, r.model, r.sdk_version, r.result_subtype, r.result_is_error,
              r.terminal_reason, r.cost_usd, r.cost_source, r.input_tokens, r.output_tokens,
              r.cache_read_tokens, r.cache_write_tokens, r.thinking_tokens, r.num_turns,
              r.started_at, r.ended_at, r.transcript_state, r.message_count, r.redaction_count,
              r.account_verified, r.prompt,
              (SELECT COUNT(*) FROM run_messages WHERE run_id = r.id) AS stored_messages
         FROM runs r JOIN goals g ON g.id = r.goal_id
         LEFT JOIN claude_accounts a ON a.id = r.claude_account_id
        WHERE r.id = ?`,
    )
    .get(runId) as Record<string, unknown> | undefined;
  if (!row) return fail(404, 'run not found');
  return ok({ run: row });
}

export function listRunMessages(
  db: DatabaseSync,
  runId: number,
  query: Record<string, string | undefined>,
  transcriptsDir?: string,
): ApiResult {
  const run = db.prepare(`SELECT id, transcript_state FROM runs WHERE id = ?`).get(runId) as
    | { id: number; transcript_state: string }
    | undefined;
  if (!run) return fail(404, 'run not found');
  const after = queryInt(query, 'after', -1);
  const limit = Math.min(Math.max(queryInt(query, 'limit', 200), 1), 500);
  if (run.transcript_state === 'archived') {
    if (!transcriptsDir) {
      return ok({ run_id: runId, transcript_state: 'archived', messages: [], archived: true });
    }
    const archived = readArchivedRun(db, runId, transcriptsDir);
    if (!archived.ok || !archived.messages) {
      return fail(410, `archived transcript unavailable: ${archived.reason ?? 'unknown'}`);
    }
    const messages = archived.messages
      .filter((m) => m.seq > after)
      .slice(0, limit)
      .map((m) => ({
        seq: m.seq,
        type: m.type,
        subtype: m.subtype,
        tool_name: m.tool_name,
        tool_use_id: m.tool_use_id,
        is_error: m.is_error,
        body: typeof m.body === 'string' ? m.body : JSON.stringify(m.body),
      }));
    return ok({
      run_id: runId,
      transcript_state: 'archived',
      messages,
      archived: true,
      sha256: archived.sha256,
      verified: true,
    });
  }
  const rows = db
    .prepare(
      `SELECT seq, ts, type, subtype, tool_name, tool_use_id, is_error, bytes_raw,
              redactions, redaction_kinds, preview, body
         FROM run_messages WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(runId, after, limit);
  return ok({ run_id: runId, transcript_state: run.transcript_state, messages: rows });
}

export function listEvents(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const filters: Array<[string, string]> = [
    ['actor_type', 'actor_type'],
    ['operator', 'operator_id'],
    ['account', 'claude_account_id'],
    ['factory', 'factory_id'],
    ['goal', 'goal_id'],
    ['kind', 'kind'],
  ];
  for (const [param, column] of filters) {
    const value = query[param];
    if (value !== undefined) {
      where.push(`${column} = ?`);
      params.push(value);
    }
  }
  const after = queryInt(query, 'after', 0);
  if (after > 0) {
    where.push('id > ?');
    params.push(after);
  }
  const from = query['from'];
  const to = query['to'];
  if (!validDateParam(from)) return fail(400, 'from must be a valid date');
  if (!validDateParam(to)) return fail(400, 'to must be a valid date');
  if (from) {
    where.push(`date(ts) >= date(?)`);
    params.push(from);
  }
  if (to) {
    where.push(`date(ts) <= date(?)`);
    params.push(to);
  }
  const limit = Math.min(Math.max(queryInt(query, 'limit', 100), 1), 500);
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, ts, actor_type, operator_id, run_id, claude_account_id, factory_id,
              goal_id, task_id, kind, message, data
         FROM events ${clause} ORDER BY id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return ok({ events: rows });
}
export * from './helpers.ts';
export * from './goals.ts';
export * from './plans.ts';
export * from './usage.ts';
export * from './catalog.ts';
export * from './kanban.ts';
export * from './ops.ts';
export * from './schedules.ts';

export function searchTranscripts(db: DatabaseSync, query: Record<string, string | undefined>): ApiResult {
  const q = (query['q'] ?? '').trim();
  if (!q) return ok({ results: [] });
  const rows = db
    .prepare(
      `SELECT m.run_id, m.seq, m.type, substr(m.preview, 1, 200) AS preview, r.goal_id, r.role, g.title AS goal_title
         FROM run_messages m JOIN runs r ON r.id = m.run_id JOIN goals g ON g.id = r.goal_id
        WHERE m.body LIKE '%' || ? || '%' OR m.preview LIKE '%' || ? || '%'
        ORDER BY m.id DESC LIMIT 50`,
    )
    .all(q, q);
  return ok({ results: rows });
}
