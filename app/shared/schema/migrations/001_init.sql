PRAGMA journal_mode = WAL;

CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_by  INTEGER REFERENCES operators(id),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE operators (
  id            INTEGER PRIMARY KEY,
  display_name  TEXT NOT NULL,
  login         TEXT NOT NULL UNIQUE,
  token_hash    TEXT,
  role          TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','viewer')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  disabled_at   TEXT
);

CREATE TABLE claude_accounts (
  id                 INTEGER PRIMARY KEY,
  account_key        TEXT NOT NULL UNIQUE,
  display_name       TEXT NOT NULL,
  email              TEXT,
  org_id             TEXT,
  org_name           TEXT,
  auth_method        TEXT,
  token_source       TEXT,
  api_key_source     TEXT,
  subscription_type  TEXT,
  sdk_subscription_type TEXT,
  plan_tier          TEXT,
  login_expires_at   TEXT,
  limit_status       TEXT NOT NULL DEFAULT 'ok' CHECK (limit_status IN ('ok','limited')),
  limited_until      TEXT,
  rate_limit_type    TEXT,
  rate_limit_utilization REAL,
  rate_limit_seen_at TEXT,
  first_seen_at      TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE factories (
  id                   TEXT PRIMARY KEY,
  label                TEXT NOT NULL,
  expected_account_id  INTEGER NOT NULL REFERENCES claude_accounts(id),
  status               TEXT NOT NULL DEFAULT 'idle'
                        CHECK (status IN ('idle','running','paused','limited','offline')),
  max_concurrency      INTEGER NOT NULL DEFAULT 1,
  daily_budget_usd     REAL,
  heartbeat_at         TEXT,
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE repos (
  id                  INTEGER PRIMARY KEY,
  name                TEXT NOT NULL UNIQUE,
  default_branch      TEXT NOT NULL DEFAULT 'main',
  owner_factory_id    TEXT REFERENCES factories(id),
  enabled             INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE goals (
  id                 INTEGER PRIMARY KEY,
  factory_id         TEXT REFERENCES factories(id),
  repo_id            INTEGER NOT NULL REFERENCES repos(id),
  title              TEXT NOT NULL,
  body               TEXT NOT NULL,
  priority           INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
                       'draft','queued','planning','plan_review','running','reviewing',
                       'fixing','waiting_human','ready_to_merge','done',
                       'paused','limited','failed','cancelled')),
  budget_usd         REAL,
  fix_rounds         INTEGER NOT NULL DEFAULT 0,
  created_by         INTEGER NOT NULL REFERENCES operators(id),
  started_by         INTEGER REFERENCES operators(id),
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  started_at         TEXT,
  finished_at        TEXT
);
CREATE INDEX goals_status ON goals(status, priority DESC, id);

CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  task_id       INTEGER REFERENCES tasks(id),
  role          TEXT NOT NULL CHECK (role IN ('planner','implement','fix','review','verify')),
  factory_id    TEXT NOT NULL REFERENCES factories(id),
  forked_from   TEXT REFERENCES sessions(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE runs (
  id                 INTEGER PRIMARY KEY,
  session_id         TEXT REFERENCES sessions(id),
  goal_id            INTEGER NOT NULL REFERENCES goals(id),
  task_id            INTEGER REFERENCES tasks(id),
  role               TEXT NOT NULL CHECK (role IN ('planner','implement','fix','review','verify')),
  factory_id         TEXT NOT NULL REFERENCES factories(id),
  claude_account_id  INTEGER REFERENCES claude_accounts(id),
  account_verified   INTEGER NOT NULL DEFAULT 0,
  trigger            TEXT NOT NULL CHECK (trigger IN
                       ('start','resume_restart','resume_answer','resume_block','resume_fix','retro')),
  model              TEXT,
  sdk_version        TEXT,
  cli_version        TEXT,
  result_subtype     TEXT,
  result_is_error    INTEGER,
  terminal_reason    TEXT,
  api_error_status   INTEGER,

  cost_usd           REAL,
  cost_source        TEXT CHECK (cost_source IN ('since_last','delta','first','unknown')),
  session_cost_cum_usd REAL,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  thinking_tokens    INTEGER,
  model_usage        TEXT,
  permission_denials TEXT,
  subagent_stats     TEXT,
  num_turns          INTEGER,
  started_at         TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at           TEXT,

  transcript_state   TEXT NOT NULL DEFAULT 'live'
                       CHECK (transcript_state IN ('live','hot','archived','missing')),
  tool_result_files  INTEGER NOT NULL DEFAULT 0,
  transcript_path    TEXT,
  transcript_sha256  TEXT,
  transcript_bytes_raw  INTEGER,
  transcript_bytes_gz   INTEGER,
  message_count      INTEGER,
  redaction_count    INTEGER NOT NULL DEFAULT 0,
  archived_at        TEXT
);
CREATE INDEX runs_account ON runs(claude_account_id, started_at);
CREATE INDEX runs_goal ON runs(goal_id, started_at);

CREATE TABLE run_messages (
  id            INTEGER PRIMARY KEY,
  run_id        INTEGER NOT NULL REFERENCES runs(id),
  seq           INTEGER NOT NULL,
  ts            TEXT NOT NULL DEFAULT (datetime('now')),
  type          TEXT NOT NULL,
  subtype       TEXT,

  tool_name     TEXT,
  tool_use_id   TEXT,
  is_error      INTEGER NOT NULL DEFAULT 0,
  bytes_raw     INTEGER NOT NULL,
  redactions    INTEGER NOT NULL DEFAULT 0,
  redaction_kinds TEXT,
  preview       TEXT,
  body          TEXT,
  UNIQUE (run_id, seq)
);
CREATE INDEX run_messages_run ON run_messages(run_id, seq);

CREATE TABLE plans (
  id            INTEGER PRIMARY KEY,
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  version       INTEGER NOT NULL,
  summary       TEXT NOT NULL,
  body          TEXT NOT NULL,
  run_id        INTEGER NOT NULL REFERENCES runs(id),
  status        TEXT NOT NULL DEFAULT 'proposed'
                  CHECK (status IN ('proposed','approved','rejected','superseded')),
  decided_by    INTEGER REFERENCES operators(id),
  decided_note  TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at    TEXT,
  UNIQUE (goal_id, version)
);

CREATE TABLE tasks (
  id             INTEGER PRIMARY KEY,
  goal_id        INTEGER NOT NULL REFERENCES goals(id),
  plan_id        INTEGER NOT NULL REFERENCES plans(id),
  key            TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('implement','fix','review','verify')),
  title          TEXT NOT NULL,
  contract       TEXT NOT NULL,
  depends_on     TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'todo'
                   CHECK (status IN ('todo','running','blocked','done','failed','cancelled')),
  worktree_path  TEXT,
  branch         TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  started_at     TEXT,
  finished_at    TEXT,
  UNIQUE (goal_id, plan_id, key)
);
CREATE INDEX tasks_goal ON tasks(goal_id, status);

CREATE TABLE events (
  id                 INTEGER PRIMARY KEY,
  ts                 TEXT NOT NULL DEFAULT (datetime('now')),
  actor_type         TEXT NOT NULL CHECK (actor_type IN ('agent','daemon','human')),
  operator_id        INTEGER REFERENCES operators(id),
  run_id             INTEGER REFERENCES runs(id),
  claude_account_id  INTEGER REFERENCES claude_accounts(id),
  factory_id         TEXT REFERENCES factories(id),
  goal_id            INTEGER REFERENCES goals(id),
  task_id            INTEGER REFERENCES tasks(id),
  kind               TEXT NOT NULL,
  message            TEXT NOT NULL,
  data               TEXT
);
CREATE INDEX events_goal ON events(goal_id, id);
CREATE INDEX events_account ON events(claude_account_id, id);

CREATE TABLE artifacts (
  id          INTEGER PRIMARY KEY,
  goal_id     INTEGER NOT NULL REFERENCES goals(id),
  task_id     INTEGER REFERENCES tasks(id),
  run_id      INTEGER REFERENCES runs(id),
  kind        TEXT NOT NULL CHECK (kind IN ('pr','branch','commit','file','url','screenshot','review')),
  ref         TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE decisions (
  id               INTEGER PRIMARY KEY,
  goal_id          INTEGER NOT NULL REFERENCES goals(id),
  task_id          INTEGER REFERENCES tasks(id),
  topic            TEXT NOT NULL,
  choice           TEXT NOT NULL,
  rationale        TEXT,
  source           TEXT NOT NULL CHECK (source IN ('plan','planner','human','assumption','rule')),
  status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','pending_review','rejected','superseded')),
  reversible       INTEGER NOT NULL DEFAULT 1,
  run_id           INTEGER REFERENCES runs(id),
  operator_id      INTEGER REFERENCES operators(id),
  rule_id          INTEGER REFERENCES rules(id),
  reviewed_run_id  INTEGER REFERENCES runs(id),
  review_note      TEXT,
  superseded_by    INTEGER REFERENCES decisions(id),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at      TEXT
);
CREATE INDEX decisions_goal_topic ON decisions(goal_id, topic, status);

CREATE TABLE blocks (
  id            INTEGER PRIMARY KEY,
  task_id       INTEGER NOT NULL REFERENCES tasks(id),
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  topic         TEXT NOT NULL,
  detail        TEXT NOT NULL,
  options       TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','escalated')),
  run_id        INTEGER NOT NULL REFERENCES runs(id),
  resolved_by   TEXT CHECK (resolved_by IN ('rule','cache','planner','human')),
  resolved_run_id INTEGER REFERENCES runs(id),
  decision_id   INTEGER REFERENCES decisions(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at   TEXT
);
CREATE INDEX blocks_open ON blocks(goal_id, status);

CREATE TABLE rules (
  id             INTEGER PRIMARY KEY,
  scope          TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global','repo')),
  repo_id        INTEGER REFERENCES repos(id),
  topic_pattern  TEXT NOT NULL,
  answer         TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_by     INTEGER NOT NULL REFERENCES operators(id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by     INTEGER REFERENCES operators(id),
  updated_at     TEXT
);

CREATE TABLE human_requests (
  id            INTEGER PRIMARY KEY,
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  kind          TEXT NOT NULL CHECK (kind IN ('question','plan_approval','merge_ready','account_mismatch')),
  prompt        TEXT NOT NULL,
  options       TEXT,
  plan_id       INTEGER REFERENCES plans(id),
  block_id      INTEGER REFERENCES blocks(id),
  created_run_id INTEGER REFERENCES runs(id),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','cancelled')),
  answer        TEXT,
  answered_by   INTEGER REFERENCES operators(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at   TEXT
);
CREATE INDEX human_requests_open ON human_requests(status, created_at);

CREATE TABLE controls (
  id            INTEGER PRIMARY KEY,
  factory_id    TEXT REFERENCES factories(id),
  goal_id       INTEGER REFERENCES goals(id),
  action        TEXT NOT NULL CHECK (action IN
                  ('start','pause','resume','cancel','reprioritize','reassign','retry')),
  payload       TEXT,
  requested_by  INTEGER NOT NULL REFERENCES operators(id),
  requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at    TEXT,
  result        TEXT
);
CREATE INDEX controls_pending ON controls(applied_at, id);

CREATE TABLE knowledge (
  id                INTEGER PRIMARY KEY,
  scope             TEXT NOT NULL CHECK (scope IN ('global','repo')),
  repo_id           INTEGER REFERENCES repos(id),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  tags              TEXT,
  status            TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','retired')),
  proposed_run_id   INTEGER REFERENCES runs(id),
  proposed_by       INTEGER REFERENCES operators(id),
  source_goal_id    INTEGER REFERENCES goals(id),
  approved_by       INTEGER REFERENCES operators(id),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  approved_at       TEXT,
  retired_at        TEXT
);

CREATE VIEW v_account_usage AS
SELECT r.claude_account_id, a.display_name, r.factory_id,
       date(r.started_at) AS day, r.role,
       count(*) AS runs, sum(r.cost_usd) AS cost_usd,
       sum(CASE WHEN r.cost_source = 'unknown' THEN 1 ELSE 0 END) AS runs_cost_unknown,
       sum(r.input_tokens) AS input_tokens, sum(r.output_tokens) AS output_tokens
FROM runs r LEFT JOIN claude_accounts a ON a.id = r.claude_account_id
GROUP BY r.claude_account_id, r.factory_id, date(r.started_at), r.role;

CREATE VIEW v_goal_cost AS
SELECT goal_id, claude_account_id, sum(cost_usd) AS cost_usd, count(*) AS runs
FROM runs GROUP BY goal_id, claude_account_id;
