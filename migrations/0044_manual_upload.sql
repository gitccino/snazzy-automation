CREATE TABLE manual_upload_batches (
  id TEXT PRIMARY KEY,
  import_run_id TEXT NOT NULL UNIQUE REFERENCES import_runs(id),
  album_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  web_origin TEXT NOT NULL,
  recaptures_table_id TEXT,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('preparing','empty','failed','editing','reviewed','applying','retry','done','cancelled')),
  revision INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0,
  starts_json TEXT NOT NULL DEFAULT '[]',
  review_json TEXT,
  error_code TEXT
);

CREATE TABLE manual_upload_photos (
  batch_id TEXT NOT NULL REFERENCES manual_upload_batches(id),
  album_id TEXT NOT NULL,
  apple_photo_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  capture_at TEXT,
  original_key TEXT,
  PRIMARY KEY (batch_id, ordinal),
  UNIQUE (album_id, apple_photo_id)
);

CREATE TABLE manual_upload_merge_locks (
  base_id TEXT NOT NULL,
  table_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES manual_upload_batches(id),
  PRIMARY KEY (base_id, table_id, record_id)
);
