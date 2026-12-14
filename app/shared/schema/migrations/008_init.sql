CREATE TABLE goal_messages (
  id INTEGER PRIMARY KEY,
  goal_id INTEGER NOT NULL REFERENCES goals(id),
  author TEXT NOT NULL CHECK (author IN ('human','master','agent','system')),
  kind TEXT NOT NULL DEFAULT 'message',
  body TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  run_id INTEGER REFERENCES runs(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX goal_messages_goal ON goal_messages(goal_id, id);
