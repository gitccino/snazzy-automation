CREATE TABLE IF NOT EXISTS line_command_errors (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  bangkok_date TEXT NOT NULL,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  command_name TEXT NOT NULL,
  raw_input TEXT,
  error_scope TEXT NOT NULL,
  error_category TEXT NOT NULL,
  error_message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_line_command_errors_bangkok_date
  ON line_command_errors (bangkok_date, occurred_at);

CREATE INDEX IF NOT EXISTS idx_line_command_errors_created_at
  ON line_command_errors (created_at);
