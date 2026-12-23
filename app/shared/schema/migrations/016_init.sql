ALTER TABLE repos ADD COLUMN preview_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE repos ADD COLUMN preview_command TEXT NOT NULL DEFAULT '';
ALTER TABLE repos ADD COLUMN preview_paths TEXT NOT NULL DEFAULT '/';
CREATE TABLE goal_previews (
  id INTEGER PRIMARY KEY,
  goal_id INTEGER NOT NULL REFERENCES goals(id),
  head TEXT NOT NULL,
  path TEXT NOT NULL,
  device TEXT NOT NULL,
  before_file TEXT,
  after_file TEXT NOT NULL,
  changed INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX goal_previews_goal ON goal_previews(goal_id, id);
