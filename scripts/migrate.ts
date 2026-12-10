import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION, resolveDbPath } from '../app/daemon/main.ts';

const dbPath = resolveDbPath({});
const db = openDatabase(dbPath);
try {
  const version = applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  console.log(`migrations applied: schema=${version}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  db.close();
}
