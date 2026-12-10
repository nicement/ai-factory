CREATE TABLE goal_templates (
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  repo_id     INTEGER REFERENCES repos(id),
  priority    INTEGER NOT NULL DEFAULT 0,
  budget_usd  REAL,
  created_by  INTEGER NOT NULL REFERENCES operators(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE goal_attachments (
  id          INTEGER PRIMARY KEY,
  goal_id     INTEGER NOT NULL REFERENCES goals(id),
  name        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  created_by  INTEGER NOT NULL REFERENCES operators(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE controls_new (
  id            INTEGER PRIMARY KEY,
  factory_id    TEXT REFERENCES factories(id),
  goal_id       INTEGER REFERENCES goals(id),
  action        TEXT NOT NULL CHECK (action IN
                  ('start','pause','resume','cancel','reprioritize','reassign','retry','purge_transcripts')),
  payload       TEXT,
  requested_by  INTEGER NOT NULL REFERENCES operators(id),
  requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at    TEXT,
  result        TEXT
);

INSERT INTO controls_new (id, factory_id, goal_id, action, payload, requested_by, requested_at, applied_at, result)
  SELECT id, factory_id, goal_id, action, payload, requested_by, requested_at, applied_at, result FROM controls;

DROP TABLE controls;

ALTER TABLE controls_new RENAME TO controls;

CREATE INDEX controls_pending ON controls(applied_at, id);
