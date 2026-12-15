import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL } from '../shared/db.ts';
import type { ApiResult } from './helpers.ts';
import { RUN_LIST_LIMIT, validDateParam, ok, fail, daysUntilExpiry } from './helpers.ts';

export function listAccounts(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, account_key, display_name, email, org_name, auth_method, subscription_type,
              plan_tier, login_expires_at, limit_status, limited_until, rate_limit_type,
              rate_limit_seen_at, first_seen_at, last_seen_at,
              (SELECT COUNT(*) FROM runs WHERE claude_account_id = claude_accounts.id) AS runs,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE claude_account_id = claude_accounts.id) AS cost_usd
         FROM claude_accounts ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    row['login_expires_in_days'] = daysUntilExpiry(row['login_expires_at'] as string | null);
  }
  return ok({ accounts: rows });
}

export function accountUsage(
  db: DatabaseSync,
  accountId: number,
  query: Record<string, string | undefined>,
): ApiResult {
  const exists = db.prepare(`SELECT id FROM claude_accounts WHERE id = ?`).get(accountId);
  if (!exists) return fail(404, 'account not found');
  const from = query['from'];
  const to = query['to'];
  const group = query['group'] ?? 'day';
  if (!validDateParam(from)) return fail(400, 'from must be a valid date');
  if (!validDateParam(to)) return fail(400, 'to must be a valid date');
  const where: string[] = ['claude_account_id = ?'];
  const params: SQLInputValue[] = [accountId];
  if (from) {
    where.push(`day >= date(?)`);
    params.push(from);
  }
  if (to) {
    where.push(`day <= date(?)`);
    params.push(to);
  }
  const clause = `WHERE ${where.join(' AND ')}`;
  if (group === 'factory') {
    const rows = db
      .prepare(
        `SELECT factory_id, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd,
                SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
           FROM v_account_usage ${clause} GROUP BY factory_id ORDER BY factory_id`,
      )
      .all(...params);
    return ok({ usage: rows, group });
  }
  if (group === 'role') {
    const rows = db
      .prepare(
        `SELECT role, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd,
                SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
           FROM v_account_usage ${clause} GROUP BY role ORDER BY role`,
      )
      .all(...params);
    return ok({ usage: rows, group });
  }
  const rows = db
    .prepare(
      `SELECT day, factory_id, role, runs, cost_usd, runs_cost_unknown, input_tokens, output_tokens
         FROM v_account_usage ${clause} ORDER BY day, factory_id, role`,
    )
    .all(...params);
  return ok({ usage: rows, group: 'day' });
}

export function accountRuns(
  db: DatabaseSync,
  accountId: number,
  query: Record<string, string | undefined>,
): ApiResult {
  const exists = db.prepare(`SELECT id FROM claude_accounts WHERE id = ?`).get(accountId);
  if (!exists) return fail(404, 'account not found');
  const from = query['from'];
  const to = query['to'];
  if (!validDateParam(from)) return fail(400, 'from must be a valid date');
  if (!validDateParam(to)) return fail(400, 'to must be a valid date');
  const where: string[] = ['claude_account_id = ?'];
  const params: SQLInputValue[] = [accountId];
  if (from) {
    where.push(`date(started_at) >= date(?)`);
    params.push(from);
  }
  if (to) {
    where.push(`date(started_at) <= date(?)`);
    params.push(to);
  }
  const rows = db
    .prepare(
      `SELECT id, goal_id, role, factory_id, cost_usd, cost_source, input_tokens,
              output_tokens, started_at, ended_at, transcript_state
         FROM runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT ${RUN_LIST_LIMIT}`,
    )
    .all(...params);
  return ok({ runs: rows });
}

export function getUsage(
  db: DatabaseSync,
  query: Record<string, string | undefined>,
): ApiResult {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const account = query['account'];
  const from = query['from'];
  const to = query['to'];
  if (!validDateParam(from)) return fail(400, 'from must be a valid date');
  if (!validDateParam(to)) return fail(400, 'to must be a valid date');
  if (account) {
    where.push('claude_account_id = ?');
    params.push(Number(account));
  }
  if (from) {
    where.push('day >= date(?)');
    params.push(from);
  }
  if (to) {
    where.push('day <= date(?)');
    params.push(to);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const daily = db
    .prepare(
      `SELECT day, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd,
              SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
         FROM v_account_usage ${clause} GROUP BY day ORDER BY day`,
    )
    .all(...params);
  const byFactory = db
    .prepare(
      `SELECT factory_id, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd
         FROM v_account_usage ${clause} GROUP BY factory_id ORDER BY factory_id`,
    )
    .all(...params);
  const byRole = db
    .prepare(
      `SELECT role, SUM(runs) AS runs, SUM(cost_usd) AS cost_usd
         FROM v_account_usage ${clause} GROUP BY role ORDER BY role`,
    )
    .all(...params);
  const modelWhere: string[] = [];
  const modelParams: SQLInputValue[] = [];
  if (account) {
    modelWhere.push('claude_account_id = ?');
    modelParams.push(Number(account));
  }
  if (from) {
    modelWhere.push(`date(started_at) >= date(?)`);
    modelParams.push(from);
  }
  if (to) {
    modelWhere.push(`date(started_at) <= date(?)`);
    modelParams.push(to);
  }
  const modelClause = modelWhere.length ? `WHERE ${modelWhere.join(' AND ')}` : '';
  const byModel = db
    .prepare(
      `SELECT COALESCE(model, 'default') AS model, COUNT(*) AS runs,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens
         FROM runs ${modelClause} GROUP BY model ORDER BY model`,
    )
    .all(...modelParams);
  const accounts = db
    .prepare(
      `SELECT id, display_name, email, limit_status, limited_until, rate_limit_type,
              rate_limit_utilization, rate_limit_seen_at FROM claude_accounts ORDER BY id`,
    )
    .all();
  const limitEvents = db
    .prepare(
      `SELECT id, ts, actor_type, claude_account_id, factory_id, goal_id, kind, message
         FROM events WHERE kind LIKE 'limit%' ORDER BY id DESC LIMIT 100`,
    )
    .all();
  const budgets = db
    .prepare(
      `SELECT f.id, f.label, f.daily_budget_usd,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs r WHERE r.factory_id = f.id
                AND date(r.started_at, 'localtime') = date('now', 'localtime')) AS today_cost_usd,
              (SELECT COUNT(*) FROM goals g WHERE g.factory_id = f.id
                AND g.status IN (${ACTIVE_GOAL_STATUS_SQL})) AS active_goals
         FROM factories f ORDER BY f.id`,
    )
    .all();
  return ok({ daily, by_factory: byFactory, by_role: byRole, by_model: byModel, accounts, limit_events: limitEvents, budgets });
}
