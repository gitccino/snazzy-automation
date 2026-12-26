ALTER TABLE manual_upload_batches ADD COLUMN has_more_photos INTEGER NOT NULL DEFAULT 0;

ALTER TABLE manual_upload_merge_locks ADD COLUMN group_id TEXT REFERENCES product_groups(id);
ALTER TABLE manual_upload_merge_locks ADD COLUMN generation INTEGER;
ALTER TABLE manual_upload_merge_locks ADD COLUMN attempt_id TEXT;
ALTER TABLE manual_upload_merge_locks ADD COLUMN write_intent_json TEXT;
