import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { withTransaction, parseJson, ACTIVE_GOAL_STATUS_SQL } from '../shared/db.ts';
import { validateSettingValue, SETTING_REGISTRY } from '../shared/settings.ts';
import { providerStatuses } from './providers.ts';
import { matchStoredProfile, MODEL_PROFILE_DEFAULTS } from '../daemon/models.ts';
import { ensureModuleBoundary } from '../daemon/git.ts';
import { newOperatorToken, setOperatorToken, OPERATOR_TOKEN_VALID_DAYS } from './auth.ts';
import type { ApiResult } from './helpers.ts';
import { ok, fail, asRecord, reqString, optInt, humanEvent, daysUntilExpiry } from './helpers.ts';

import { previewPaths } from '../daemon/preview.ts';

export function listRules(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, scope, repo_id, topic_pattern, answer, enabled, created_by, created_at, updated_by, updated_at
         FROM rules ORDER BY id`,
    )
    .all();
  return ok({ rules: rows });
}

export function createRule(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const topic = reqString(record, 'topic_pattern');
  const answer = reqString(record, 'answer');
  if (!topic) return fail(400, 'topic_pattern is required');
  if (!answer) return fail(400, 'answer is required');
  const scope = reqString(record, 'scope') ?? 'global';
  if (scope !== 'global' && scope !== 'repo') return fail(400, 'scope must be global or repo');
  const repoId = optInt(record, 'repo_id');
  const row = db
    .prepare(
      `INSERT INTO rules (scope, repo_id, topic_pattern, answer, created_by) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(scope, repoId, topic, answer, operatorId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'rule_create',
    message: `rule ${Number(row.lastInsertRowid)} created: ${topic}`,
  });
  return ok({ rule_id: Number(row.lastInsertRowid) }, 201);
}

export function patchRule(
  db: DatabaseSync,
  ruleId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM rules WHERE id = ?`).get(ruleId);
  if (!exists) return fail(404, 'rule not found');
  const enabled = record['enabled'];
  const answer = reqString(record, 'answer');
  const topic = reqString(record, 'topic_pattern');
  if (typeof enabled === 'boolean') {
    db.prepare(`UPDATE rules SET enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, ruleId);
  }
  if (answer !== null) {
    db.prepare(`UPDATE rules SET answer = ? WHERE id = ?`).run(answer, ruleId);
  }
  if (topic !== null) {
    db.prepare(`UPDATE rules SET topic_pattern = ? WHERE id = ?`).run(topic, ruleId);
  }
  db.prepare(`UPDATE rules SET updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(
    operatorId,
    ruleId,
  );
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'rule_update',
    message: `rule ${ruleId} updated`,
  });
  return ok({ rule_id: ruleId });
}

export function listKnowledge(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, scope, repo_id, title, body, tags, status, source_goal_id, created_at, approved_at, retired_at
         FROM knowledge ORDER BY created_at DESC`,
    )
    .all();
  return ok({ knowledge: rows });
}

export function createKnowledge(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const title = reqString(record, 'title');
  const knowledgeBody = reqString(record, 'body');
  if (!title) return fail(400, 'title is required');
  if (!knowledgeBody) return fail(400, 'body is required');
  const scope = reqString(record, 'scope') ?? 'global';
  if (scope !== 'global' && scope !== 'repo') return fail(400, 'scope must be global or repo');
  const repoId = optInt(record, 'repo_id');
  const goalId = optInt(record, 'source_goal_id');
  const row = db
    .prepare(
      `INSERT INTO knowledge (scope, repo_id, title, body, proposed_by, source_goal_id) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(scope, repoId, title, knowledgeBody, operatorId, goalId);
  return ok({ knowledge_id: Number(row.lastInsertRowid) }, 201);
}

export function knowledgeAction(
  db: DatabaseSync,
  knowledgeId: number,
  action: string,
  operatorId: number,
): ApiResult {
  const row = db
    .prepare(`SELECT id, status FROM knowledge WHERE id = ?`)
    .get(knowledgeId) as { id: number; status: string } | undefined;
  if (!row) return fail(404, 'knowledge not found');
  if (action === 'approve') {
    if (row.status !== 'proposed') return fail(400, 'only proposed knowledge can be approved');
    db.prepare(
      `UPDATE knowledge SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE id = ?`,
    ).run(operatorId, knowledgeId);
  } else if (action === 'retire') {
    if (row.status === 'retired') return fail(400, 'already retired');
    db.prepare(
      `UPDATE knowledge SET status = 'retired', retired_at = datetime('now') WHERE id = ?`,
    ).run(knowledgeId);
  } else {
    return fail(400, 'action must be approve or retire');
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'knowledge_update',
    message: `knowledge ${knowledgeId} ${action}`,
  });
  return ok({ knowledge_id: knowledgeId, status: action === 'approve' ? 'approved' : 'retired' });
}

export function listRepos(db: DatabaseSync): ApiResult {
  const rows = db.prepare(`SELECT id, name, default_branch, owner_factory_id, enabled, local_path, preview_enabled, preview_command, preview_paths,
              (SELECT MAX(created_at) FROM goals WHERE goals.repo_id = repos.id) AS last_goal_at
         FROM repos ORDER BY id`).all();
  return ok({ repos: rows });
}

const ISSUE_LIMIT = 50;
const ISSUE_BODY_MAX = 20000;
const execFileAsync = promisify(execFile);

async function defaultGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, { timeout: 20000, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

export async function listRepoIssues(
  db: DatabaseSync,
  repoId: number,
  gh: (args: string[]) => Promise<string> = defaultGh,
): Promise<ApiResult> {
  const repo = db.prepare(`SELECT name FROM repos WHERE id = ?`).get(repoId) as { name: string } | undefined;
  if (!repo) return fail(404, 'repo not found');
  if (!REPO_NAME_PATTERN.test(repo.name) || !repo.name.includes('/')) return fail(400, 'GitHub 레포가 아닙니다.');
  try {
    const [list, login] = await Promise.all([
      gh(['issue', 'list', '-R', repo.name, '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', 'number,title,body,url,author']),
      gh(['api', 'user', '--jq', '.login']),
    ]);
    const rows = JSON.parse(list) as Array<{
      number: number;
      title: string;
      body: string | null;
      url: string;
      author: { login: string } | null;
    }>;
    return ok({
      issues: rows.map((row) => ({
        number: row.number,
        title: row.title,
        body: (row.body ?? '').slice(0, ISSUE_BODY_MAX),
        url: row.url,
        author: row.author?.login ?? '',
        own: Boolean(row.author?.login) && row.author?.login === login.trim(),
      })),
    });
  } catch (err) {
    console.error(`issue list failed for ${repo.name}: ${err instanceof Error ? err.message : String(err)}`);
    return fail(502, 'GitHub 이슈를 가져오지 못했습니다. gh 로그인과 레포 권한을 확인하세요.');
  }
}

export interface RepoDeps {
  reposRoot?: string;
  execute?: (command: string[]) => string;
}

const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/;

function defaultExecute(command: string[]): string {
  try {
    return execFileSync(command[0] as string, command.slice(1), {
      encoding: 'utf-8',
      timeout: 120000,
    });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || (err instanceof Error ? err.message : 'command failed'));
  }
}

export function createRepo(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
  deps: RepoDeps = {},
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const rawName = reqString(record, 'name');
  if (!rawName) return fail(400, 'name is required');
  if (!REPO_NAME_PATTERN.test(rawName) || rawName.includes('..')) {
    return fail(400, 'name must be owner/name or a plain repo name');
  }
  const mode = reqString(record, 'mode') ?? 'register';
  if (mode !== 'register' && mode !== 'clone' && mode !== 'create') {
    return fail(400, 'mode must be register, clone, or create');
  }
  const visibility = reqString(record, 'visibility') ?? 'private';
  if (visibility !== 'private' && visibility !== 'public') {
    return fail(400, 'visibility must be private or public');
  }
  const branch = reqString(record, 'default_branch') ?? 'main';
  const factoryId = reqString(record, 'owner_factory_id');
  const execute = deps.execute ?? defaultExecute;
  let name = rawName;
  let localPath: string | null = null;
  if (mode !== 'register') {
    try {
      const login = (!name.includes('/') || mode === 'create')
        ? execute(['gh', 'api', 'user', '--jq', '.login']).trim()
        : '';
      if ((!name.includes('/') || mode === 'create') && !login) return fail(502, 'could not resolve GitHub account');
      if (!name.includes('/')) {
        if (mode === 'clone') return fail(400, 'clone needs owner/name');
        name = `${login}/${name}`;
      } else if (mode === 'create' && name.split('/')[0] !== login) {
        return fail(400, `GitHub 계정 불일치: 현재 계정은 ${login}인데 ${name}을 만들려고 합니다. 계정을 바꾸거나 이름을 확인하세요.`);
      }
      const reposRoot = path.resolve(deps.reposRoot ?? path.join(process.cwd(), 'data', 'repos'));
      localPath = path.join(reposRoot, name.replace('/', '-'));
      ensureModuleBoundary(reposRoot);
      if (!fs.existsSync(path.join(localPath, '.git'))) {
        if (mode === 'create') {
          try {
            execute(['gh', 'repo', 'create', name, `--${visibility}`, '--add-readme']);
          } catch (err) {
            const message = err instanceof Error ? err.message : '';
            if (!/already exists/i.test(message)) throw err;
          }
        }
        execute(['gh', 'repo', 'clone', name, localPath]);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'gh command failed';
      return fail(502, `repo ${mode} failed: ${message.split('\n').slice(0, 3).join(' ')}`);
    }
  }
  const existing = db.prepare(`SELECT id, local_path FROM repos WHERE name = ?`).get(name) as
    | { id: number; local_path: string | null }
    | undefined;
  if (existing) {
    if (localPath && !existing.local_path) {
      db.prepare(`UPDATE repos SET local_path = ? WHERE id = ?`).run(localPath, existing.id);
    }
    return ok({ repo_id: existing.id, name, local_path: localPath ?? existing.local_path }, 200);
  }
  const row = db
    .prepare(`INSERT INTO repos (name, default_branch, owner_factory_id, local_path) VALUES (?, ?, ?, ?)`)
    .run(name, branch, factoryId, localPath);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'repo_create',
    message: `repo ${name} ${mode === 'register' ? 'registered' : mode === 'create' ? 'created and cloned' : 'cloned'}`,
  });
  return ok({ repo_id: Number(row.lastInsertRowid), name, local_path: localPath }, 201);
}

export function patchRepo(
  db: DatabaseSync,
  repoId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM repos WHERE id = ?`).get(repoId);
  if (!exists) return fail(404, 'repo not found');
  const enabled = record['enabled'];
  const factoryId = reqString(record, 'owner_factory_id');
  const command = record['preview_command'];
  const paths = record['preview_paths'];
  if (command !== undefined && (typeof command !== 'string' || command.length > 500 || /[\u0000\n\r]/.test(command))) {
    return fail(400, '미리보기 명령은 한 줄로 500자까지 적을 수 있습니다.');
  }
  const cleanPaths = typeof paths === 'string' ? previewPaths(paths) : [];
  if (paths !== undefined && cleanPaths.length === 0) return fail(400, '주소는 /로 시작해야 합니다. 예: /, /orders');
  if (typeof command === 'string') db.prepare(`UPDATE repos SET preview_command = ? WHERE id = ?`).run(command.trim(), repoId);
  if (cleanPaths.length > 0) db.prepare(`UPDATE repos SET preview_paths = ? WHERE id = ?`).run(cleanPaths.join('\n'), repoId);
  if (typeof record['preview_enabled'] === 'boolean') {
    db.prepare(`UPDATE repos SET preview_enabled = ? WHERE id = ?`).run(record['preview_enabled'] ? 1 : 0, repoId);
  }
  if (typeof enabled === 'boolean') {
    db.prepare(`UPDATE repos SET enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, repoId);
  }
  if (factoryId !== null) {
    db.prepare(`UPDATE repos SET owner_factory_id = ? WHERE id = ?`).run(factoryId, repoId);
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'repo_update',
    message: `repo ${repoId} updated`,
  });
  return ok({ repo_id: repoId });
}

export function listOperators(db: DatabaseSync): ApiResult {
  const rows = db
    .prepare(
      `SELECT id, display_name, login, role, created_at, disabled_at, token_set_at FROM operators ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const setAt = row['token_set_at'] as string | null;
    if (!setAt) {
      row['token_expires_in_days'] = null;
      continue;
    }
    const text = setAt.includes('T') ? setAt : `${setAt.replace(' ', 'T')}Z`;
    const setMs = Date.parse(text);
    row['token_expires_in_days'] = Number.isNaN(setMs)
      ? null
      : daysUntilExpiry(new Date(setMs + OPERATOR_TOKEN_VALID_DAYS * 86400000).toISOString());
  }
  return ok({ operators: rows });
}

export function rotateOperatorToken(
  db: DatabaseSync,
  targetId: number,
  operatorId: number,
): ApiResult {
  const exists = db.prepare(`SELECT id, login FROM operators WHERE id = ?`).get(targetId) as
    | { id: number; login: string }
    | undefined;
  if (!exists) return fail(404, 'operator not found');
  const token = newOperatorToken();
  setOperatorToken(db, targetId, token);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'operator_token_rotate',
    message: `operator ${exists.login} token rotated`,
  });
  return ok({ operator_id: targetId, token });
}

export function createOperator(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const login = reqString(record, 'login');
  const displayName = reqString(record, 'display_name');
  if (!login) return fail(400, 'login is required');
  if (!displayName) return fail(400, 'display_name is required');
  const role = reqString(record, 'role') ?? 'viewer';
  if (role !== 'owner' && role !== 'viewer') return fail(400, 'role must be owner or viewer');
  try {
    const row = db
      .prepare(`INSERT INTO operators (display_name, login, role) VALUES (?, ?, ?)`)
      .run(displayName, login, role);
    humanEvent(db, operatorId, {
      goalId: null,
      kind: 'operator_create',
      message: `operator ${login} created`,
    });
    return ok({ operator_id: Number(row.lastInsertRowid) }, 201);
  } catch {
    return fail(400, 'login already exists');
  }
}

export function patchOperator(
  db: DatabaseSync,
  targetId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const exists = db.prepare(`SELECT id FROM operators WHERE id = ?`).get(targetId);
  if (!exists) return fail(404, 'operator not found');
  const role = reqString(record, 'role');
  const displayName = reqString(record, 'display_name');
  const disable = record['disabled'];
  if (role !== null) {
    if (role !== 'owner' && role !== 'viewer') return fail(400, 'role must be owner or viewer');
    db.prepare(`UPDATE operators SET role = ? WHERE id = ?`).run(role, targetId);
  }
  if (displayName !== null) {
    db.prepare(`UPDATE operators SET display_name = ? WHERE id = ?`).run(displayName, targetId);
  }
  if (disable === true) {
    db.prepare(`UPDATE operators SET disabled_at = datetime('now') WHERE id = ?`).run(targetId);
  } else if (disable === false) {
    db.prepare(`UPDATE operators SET disabled_at = NULL WHERE id = ?`).run(targetId);
  }
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'operator_update',
    message: `operator ${targetId} updated`,
  });
  return ok({ operator_id: targetId });
}

export function getSettings(db: DatabaseSync): ApiResult {
  const rows = db.prepare(`SELECT key, value, updated_by, updated_at FROM settings ORDER BY key`).all();
  const settings: Record<string, string> = {};
  for (const def of SETTING_REGISTRY) {
    settings[def.key] = def.default;
  }
  const storedKeys: string[] = [];
  for (const row of rows as Array<{ key: string; value: string }>) {
    settings[row.key] = row.value;
    storedKeys.push(row.key);
  }
  return ok({ settings, stored_keys: storedKeys, model_profile: matchStoredProfile(db), model_presets: MODEL_PROFILE_DEFAULTS, providers: providerStatuses() });
}

export function patchSettings(
  db: DatabaseSync,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const settings = asRecord(record['settings']);
  if (!settings) return fail(400, 'settings object is required');
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value !== 'string') return fail(400, `setting ${key} must be a string`);
    const check = validateSettingValue(key, value);
    if (!check.ok) return fail(400, check.reason);
  }
  withTransaction(db, () => {
    for (const [key, value] of Object.entries(settings)) {
      db.prepare(
        `INSERT INTO settings (key, value, updated_by) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')`,
      ).run(key, value as string, operatorId);
    }
    humanEvent(db, operatorId, {
      goalId: null,
      kind: 'settings_update',
      message: `settings updated: ${Object.keys(settings).join(', ')}`,
    });
  });
  return ok({ settings });
}

export function patchKnowledge(
  db: DatabaseSync,
  knowledgeId: number,
  body: unknown,
  operatorId: number,
): ApiResult {
  const record = asRecord(body);
  if (!record) return fail(400, 'body must be an object');
  const row = db
    .prepare(`SELECT id, status FROM knowledge WHERE id = ?`)
    .get(knowledgeId) as { id: number; status: string } | undefined;
  if (!row) return fail(404, 'knowledge not found');
  if (row.status !== 'proposed') return fail(400, 'only proposed knowledge can be edited');
  const title = reqString(record, 'title');
  const knowledgeBody = reqString(record, 'body');
  const tags = reqString(record, 'tags');
  db.prepare(
    `UPDATE knowledge SET title = COALESCE(?, title), body = COALESCE(?, body), tags = COALESCE(?, tags) WHERE id = ?`,
  ).run(title, knowledgeBody, tags, knowledgeId);
  humanEvent(db, operatorId, {
    goalId: null,
    kind: 'knowledge_edit',
    message: `knowledge ${knowledgeId} edited`,
  });
  return ok({ knowledge_id: knowledgeId });
}
