import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../app/shared/db.ts';
import { resolveDbPath } from '../app/daemon/main.ts';
import { buildVacuumIntoSql } from '../app/daemon/backup.ts';

const target = process.argv[2];
if (!target) {
  console.error('usage: node scripts/backup.ts BACKUP_FILE');
  process.exit(1);
}

const source = resolveDbPath({});
if (!fs.existsSync(source)) {
  console.error(`database not found: ${source}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
const db = openDatabase(source);
try {
  db.exec(buildVacuumIntoSql(target));
} finally {
  db.close();
}
const copy = openDatabase(target);
try {
  const row = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  if (row.integrity_check !== 'ok') throw new Error(`backup is damaged: ${row.integrity_check}`);
} finally {
  copy.close();
}
console.log(`backup written: ${target}`);
