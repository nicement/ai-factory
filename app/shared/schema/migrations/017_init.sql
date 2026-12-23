ALTER TABLE goals ADD COLUMN schedule_id INTEGER;
CREATE TABLE goal_schedules (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  priority INTEGER NOT NULL DEFAULT 0,
  budget_usd REAL,
  repeat TEXT NOT NULL CHECK (repeat IN ('daily','weekdays','weekly','monthly')),
  day INTEGER NOT NULL DEFAULT 1,
  time TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  last_goal_id INTEGER,
  last_result TEXT,
  created_by INTEGER NOT NULL REFERENCES operators(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
