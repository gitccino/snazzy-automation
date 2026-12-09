CREATE TABLE pending_line_commands_status (
  token TEXT PRIMARY KEY, source_event_id TEXT NOT NULL UNIQUE, apply_event_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('soldout','revert','inventory-status')),
  status TEXT NOT NULL CHECK(status IN ('pending','applying','approved','rejected','expired','failed')),
  requester_user_id TEXT NOT NULL, group_id TEXT NOT NULL, product_id TEXT NOT NULL,
  sold_price INTEGER CHECK(sold_price IS NULL OR sold_price > 0),
  before_json TEXT NOT NULL, after_json TEXT NOT NULL, target_action_id TEXT,
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, resolver_actor TEXT,
  workflow_id TEXT, mutation_actor TEXT, mutation_correlation_id TEXT,
  monitor_workflow_id TEXT, resolution_reason TEXT, resolution_action_seq INTEGER,
  monitoring_state TEXT CHECK(monitoring_state IN ('registered','ended','unresolved')),
  settings_context_json TEXT
);
INSERT INTO pending_line_commands_status
  (rowid, token, source_event_id, apply_event_id, kind, status, requester_user_id, group_id, product_id,
   sold_price, before_json, after_json, target_action_id, expires_at, created_at, resolved_at, resolver_actor,
   workflow_id, mutation_actor, mutation_correlation_id, monitor_workflow_id, resolution_reason,
   resolution_action_seq, monitoring_state, settings_context_json)
SELECT rowid, token, source_event_id, apply_event_id, kind, status, requester_user_id, group_id, product_id,
   sold_price, before_json, after_json, target_action_id, expires_at, created_at, resolved_at, resolver_actor,
   workflow_id, mutation_actor, mutation_correlation_id, monitor_workflow_id, resolution_reason,
   resolution_action_seq, monitoring_state, settings_context_json
FROM pending_line_commands;
DROP TABLE pending_line_commands;
ALTER TABLE pending_line_commands_status RENAME TO pending_line_commands;
CREATE INDEX idx_pending_line_group_status ON pending_line_commands(group_id,status,expires_at);
CREATE UNIQUE INDEX idx_one_active_revert_per_action ON pending_line_commands(target_action_id)
  WHERE kind = 'revert' AND status IN ('pending','applying');
CREATE UNIQUE INDEX idx_one_active_line_mutation_per_product ON pending_line_commands(product_id)
  WHERE status IN ('pending','applying');

CREATE TABLE line_actions_status (
  id TEXT PRIMARY KEY, pending_token TEXT NOT NULL UNIQUE, group_id TEXT NOT NULL, product_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('soldout','revert','inventory-status')),
  before_json TEXT NOT NULL, after_json TEXT NOT NULL, actor TEXT NOT NULL, correlation_id TEXT NOT NULL,
  created_at TEXT NOT NULL, reverted_by_action_id TEXT, commit_seq INTEGER
);
INSERT INTO line_actions_status
  (rowid, id, pending_token, group_id, product_id, kind, before_json, after_json, actor, correlation_id,
   created_at, reverted_by_action_id, commit_seq)
SELECT rowid, id, pending_token, group_id, product_id, kind, before_json, after_json, actor, correlation_id,
   created_at, reverted_by_action_id, commit_seq
FROM line_actions;
DROP TABLE line_actions;
ALTER TABLE line_actions_status RENAME TO line_actions;
CREATE INDEX idx_line_actions_group_created ON line_actions(group_id, created_at DESC);
CREATE UNIQUE INDEX idx_line_action_commit_sequence ON line_actions(product_id,commit_seq);
