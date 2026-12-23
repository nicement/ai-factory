import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/main.ts';
import { sessionAttachments } from '../app/daemon/attachments.ts';
import { runSession } from '../app/daemon/runsession.ts';
import { buildSdkToolGuard } from '../app/daemon/sessions.ts';
import type { LoopDeps, QueryRequest } from '../app/daemon/sessions.ts';
import { buildCodexArgs } from '../app/daemon/providers/codex.ts';
import { createGoal } from '../app/web/goals.ts';
import { createAttachment } from '../app/web/ops.ts';

function setup(): { db: DatabaseSync; dir: string; dbPath: string; files: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-attach-')));
  const dbPath = path.join(dir, 'factory.db');
  const db = openDatabase(dbPath);
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner');
    INSERT INTO claude_accounts (id, account_key, display_name, email, org_name) VALUES (1, 'k', 'owner', 'owner@example.com', 'Owner Org');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'a/b', 'main', 'f1')`);
  return { db, dir, dbPath, files: path.join(dir, 'attachments') };
}

const b64 = (text: string): string => Buffer.from(text).toString('base64');
const goalWith = (attachments: unknown) => ({ body: '이 오류를 고쳐줘', repo_id: 1, attachments });

test('맡길 때 첨부한 사진은 목표가 시작되기 전에 저장되고 같은 이름은 번호를 붙인다', () => {
  const { db, dir, files } = setup();
  try {
    const created = createGoal(db, goalWith([{ name: 'image.jpg', content_base64: b64('one') }, { name: 'image.jpg', content_base64: b64('two') }]), 1, files);
    assert.equal(created.status, 201);
    const goalId = (created.body as { goal_id: number }).goal_id;
    assert.deepEqual(fs.readdirSync(path.join(files, String(goalId))).sort(), ['image-2.jpg', 'image.jpg']);
    for (const bad of [[{ name: '../x', content_base64: b64('x') }], [{ name: 'a\nb', content_base64: b64('x') }], [{ name: 'x' }], Array(6).fill({ name: 'x', content_base64: b64('x') }), 'x']) {
      assert.equal(createGoal(db, goalWith(bad), 1, files).status, 400);
    }
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM goals`).get() as { n: number }).n, 1);
    assert.equal(createAttachment(db, goalId, { name: 'big.bin', content_base64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') }, 1, files).status, 400);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('첨부는 모든 세션에 전달되고 그 폴더만 읽을 수 있다', async () => {
  const { db, dir, dbPath, files } = setup();
  try {
    createGoal(db, goalWith([{ name: '오류 화면.png', content_base64: b64('png') }]), 1, files);
    createGoal(db, goalWith([{ name: 'other.png', content_base64: b64('png') }]), 1, files);
    db.exec(`UPDATE goals SET factory_id = 'f1'`);
    const attached = sessionAttachments(db, dbPath, 1);
    const file = path.join(files, '1', '오류 화면.png');
    assert.deepEqual(attached.files, [file]);
    const requests: QueryRequest[] = [];
    const deps = {
      sdk: {
        query(request: QueryRequest) {
          requests.push(request);
          return {
            async accountInfo() {
              return { email: 'owner@example.com', organization: 'Owner Org', subscriptionType: 'Claude Max' };
            },
            async *[Symbol.asyncIterator]() {
              yield { type: 'result', subtype: 'success', total_cost_usd: 0, session_id: 's' };
            },
          };
        },
      },
      repoRoot: dir,
      workRoot: dir,
      expectedAccount: { claudeAccountId: 1, email: 'owner@example.com', orgName: 'Owner Org' },
    } as unknown as LoopDeps;
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    await runSession(db, deps, { goalId: 1, taskId: null, role: 'planner', factoryId: 'f1', trigger: 'start', prompt: 'Plan', cwd: repo });
    const request = requests[0] as QueryRequest;
    assert.ok(request.prompt.startsWith('Plan\n\n'));
    assert.ok(request.prompt.includes(JSON.stringify(file)));
    const allowed = async (tool: string, input: unknown): Promise<string> => (await request.canUseTool?.(tool, input))?.behavior ?? '';
    assert.equal(await allowed('Read', { file_path: file }), 'allow');
    assert.equal(await allowed('Write', { file_path: file }), 'deny');
    assert.equal(await allowed('Read', { file_path: path.join(files, '2', 'other.png') }), 'deny');
    assert.equal(await allowed('Read', { file_path: path.join(files, '1', '..', '..', 'factory.db') }), 'deny');
    fs.symlinkSync(dbPath, path.join(files, '1', 'link.png'));
    assert.equal(await allowed('Read', { file_path: path.join(files, '1', 'link.png') }), 'deny');
    fs.writeFileSync(path.join(files, '1', '.env'), 'x');
    const guard = buildSdkToolGuard(repo, path.join(files, '1'));
    assert.equal((await guard.canUseTool('Read', { file_path: path.join(files, '1', '.env') })).behavior, 'deny');
    assert.ok(buildCodexArgs({ ...request, prompt: 'x' }).includes('--image'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
