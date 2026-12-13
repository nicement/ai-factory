import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/main.ts';
import { createRepo, listRepos } from '../app/web/catalog.ts';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-repos-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.prepare(`INSERT INTO operators (display_name, login, role) VALUES ('owner', 'owner', 'owner')`).run();
  const commands: string[][] = [];
  const execute = (command: string[]): string => {
    commands.push(command);
    if (command[1] === 'api') return 'nicement\n';
    if (command[1] === 'repo' && command[2] === 'clone') {
      fs.mkdirSync(path.join(command[4] as string, '.git'), { recursive: true });
    }
    return '';
  };
  return { dir, db, commands, execute, reposRoot: path.join(dir, 'repos') };
}

test('새 레포: gh repo create 후 클론하고 local_path를 저장한다', () => {
  const { dir, db, commands, execute, reposRoot } = setup();
  try {
    const result = createRepo(db, { name: 'new-thing', mode: 'create', visibility: 'private' }, 1, {
      reposRoot,
      execute,
    });
    assert.equal(result.status, 201);
    assert.deepEqual(commands[0], ['gh', 'api', 'user', '--jq', '.login']);
    assert.deepEqual(commands[1], ['gh', 'repo', 'create', 'nicement/new-thing', '--private', '--add-readme']);
    assert.equal(commands[2]?.[2], 'clone');
    const row = db.prepare(`SELECT name, local_path FROM repos`).get() as {
      name: string;
      local_path: string;
    };
    assert.equal(row.name, 'nicement/new-thing');
    assert.equal(row.local_path, path.join(reposRoot, 'nicement-new-thing'));
    const listed = listRepos(db).body as { repos: Array<{ local_path: string }> };
    assert.equal(listed.repos[0]?.local_path, row.local_path);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('기존 레포 가져오기: owner/name 클론, 중복 등록은 기존 id 반환', () => {
  const { dir, db, commands, execute, reposRoot } = setup();
  try {
    const first = createRepo(db, { name: 'nicement/ai-factory', mode: 'clone' }, 1, {
      reposRoot,
      execute,
    });
    assert.equal(first.status, 201);
    assert.equal(commands.length, 1);
    const second = createRepo(db, { name: 'nicement/ai-factory', mode: 'clone' }, 1, {
      reposRoot,
      execute,
    });
    assert.equal(second.status, 200);
    assert.equal(
      (second.body as { repo_id: number }).repo_id,
      (first.body as { repo_id: number }).repo_id,
    );
    assert.equal(commands.length, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('레포 이름 검증과 gh 실패는 오류로 돌아온다', () => {
  const { dir, db, execute, reposRoot } = setup();
  try {
    assert.equal(createRepo(db, { name: '../evil', mode: 'create' }, 1, { reposRoot, execute }).status, 400);
    assert.equal(createRepo(db, { name: 'bare', mode: 'clone' }, 1, { reposRoot, execute }).status, 400);
    const failing = createRepo(db, { name: 'nicement/x', mode: 'clone' }, 1, {
      reposRoot,
      execute: () => {
        throw new Error('repository not found');
      },
    });
    assert.equal(failing.status, 502);
    assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM repos`).get() as { c: number }).c, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
