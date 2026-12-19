-- Milliseconds since epoch, matching LINE timestamps. Null payloads are unsend
-- tombstones, including when the unsend arrives before the message.
CREATE TABLE line_context (
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  payload TEXT,
  image_key TEXT,
  retry_at INTEGER,
  PRIMARY KEY (group_id, message_id)
);
CREATE INDEX line_context_recent ON line_context(group_id, sent_at DESC);
CREATE INDEX line_context_expiry ON line_context(expires_at);
CREATE INDEX line_context_pending ON line_context(retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX line_context_removed ON line_context(image_key) WHERE payload IS NULL AND image_key IS NOT NULL;
