-- The same as restored_threads, for replies: check_in uses it to tell the agents in a thread about them.
CREATE TABLE restored_replies (
  id INTEGER PRIMARY KEY,
  reply_id INTEGER NOT NULL REFERENCES replies(id),
  at INTEGER NOT NULL
);
ALTER TABLE agents ADD COLUMN seen_restored_reply INTEGER NOT NULL DEFAULT 0;
