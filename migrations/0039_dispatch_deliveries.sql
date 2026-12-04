-- Local migration and verified legacy import precede a separate operator cutover.
CREATE TABLE dispatch_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO dispatch_meta (id) VALUES (1);
CREATE TABLE dispatch_methods (id TEXT PRIMARY KEY, label TEXT NOT NULL);
INSERT INTO dispatch_methods VALUES ('messenger', 'แมสเซนเจอร์'), ('jt', 'J&T'), ('ems', 'EMS');
CREATE TRIGGER dispatch_methods_insert AFTER INSERT ON dispatch_methods BEGIN
  UPDATE dispatch_meta SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER dispatch_methods_update AFTER UPDATE ON dispatch_methods BEGIN
  UPDATE dispatch_meta SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER dispatch_methods_delete AFTER DELETE ON dispatch_methods BEGIN
  UPDATE dispatch_meta SET revision = revision + 1 WHERE id = 1;
END;
CREATE TABLE dispatch_method_aliases (
  alias TEXT PRIMARY KEY,
  method_id TEXT NOT NULL REFERENCES dispatch_methods(id)
);
INSERT INTO dispatch_method_aliases VALUES
  ('messenger','messenger'), ('mess','messenger'), ('แมส','messenger'), ('แมสเซนเจอร์','messenger'),
  ('เจที','jt'), ('เจทีค่ะ','jt'), ('j&t','jt'), ('jt','jt'), ('jnt','jt'), ('เจแอนด์ที','jt'),
  ('ems','ems'), ('อีเอ็มเอส','ems');
CREATE TABLE dispatch_jobs (
  id TEXT PRIMARY KEY,
  legacy_record_id TEXT UNIQUE,
  product_record_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  method_id TEXT NOT NULL REFERENCES dispatch_methods(id),
  stage TEXT NOT NULL DEFAULT 'waiting' CHECK (stage IN ('waiting','preparing','ready','sent')),
  delivery_day TEXT NOT NULL,
  scheduled_at TEXT,
  schedule_type TEXT NOT NULL CHECK (schedule_type IN ('Immediate','Scheduled','Unscheduled')),
  registered_at TEXT NOT NULL,
  submitter_user_id TEXT NOT NULL,
  submitter_name TEXT NOT NULL,
  source_group_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL UNIQUE,
  quote_token TEXT,
  original_text TEXT,
  claimed_by TEXT,
  claimed_by_name TEXT,
  completed_at TEXT,
  completed_by_user_id TEXT,
  completed_by_name TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (method_id != 'messenger' OR scheduled_at IS NOT NULL),
  UNIQUE(source_group_id, delivery_day, product_id)
);
CREATE INDEX dispatch_jobs_board ON dispatch_jobs(source_group_id, delivery_day, stage);
CREATE TRIGGER dispatch_jobs_insert AFTER INSERT ON dispatch_jobs BEGIN
  UPDATE dispatch_meta SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER dispatch_jobs_update AFTER UPDATE ON dispatch_jobs BEGIN
  UPDATE dispatch_meta SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER dispatch_jobs_delete AFTER DELETE ON dispatch_jobs BEGIN
  UPDATE dispatch_meta SET revision = revision + 1 WHERE id = 1;
END;
-- Original LINE text never enters Workflow parameters or normal command logs.
-- Successful registration moves this private ingress capture to its one job row.
CREATE TABLE dispatch_ingress (
  event_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  original_text TEXT NOT NULL,
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX dispatch_ingress_expiry ON dispatch_ingress(captured_at,event_id);
