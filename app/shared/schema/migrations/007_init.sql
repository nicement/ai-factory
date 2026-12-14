ALTER TABLE goals ADD COLUMN master_session_id TEXT;
CREATE TABLE goal_comments (
  id INTEGER PRIMARY KEY,
  goal_id INTEGER NOT NULL REFERENCES goals(id),
  author TEXT NOT NULL CHECK (author IN ('human','master')),
  body TEXT NOT NULL,
  run_id INTEGER REFERENCES runs(id),
  answered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX goal_comments_goal ON goal_comments(goal_id, id);
