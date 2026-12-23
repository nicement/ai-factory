CREATE TABLE pr_checks (
  goal_id INTEGER PRIMARY KEY REFERENCES goals(id),
  head TEXT NOT NULL,
  state TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  fix_rounds INTEGER NOT NULL DEFAULT 0,
  since TEXT NOT NULL DEFAULT (datetime('now')),
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
