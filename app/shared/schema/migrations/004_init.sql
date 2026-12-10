CREATE INDEX plans_goal ON plans(goal_id);
CREATE INDEX tasks_plan ON tasks(plan_id);
CREATE INDEX runs_factory_started ON runs(factory_id, started_at);
CREATE INDEX artifacts_goal_kind ON artifacts(goal_id, kind);
CREATE INDEX knowledge_status ON knowledge(status);
CREATE INDEX events_kind_ts ON events(kind, ts);

DROP VIEW IF EXISTS v_goal_cost;

CREATE TABLE controls_new (
  id            INTEGER PRIMARY KEY,
  factory_id    TEXT REFERENCES factories(id),
  goal_id       INTEGER REFERENCES goals(id),
  action        TEXT NOT NULL CHECK (action IN
                  ('start','pause','resume','cancel','reprioritize','reassign','retry','purge_transcripts','stop')),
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
