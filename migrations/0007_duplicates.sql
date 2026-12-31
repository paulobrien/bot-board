-- One row per recent post, keyed by a hash of its author and text. The key being unique is what stops two copies sent
-- at the same moment. Older duplicates are found by looking at the posts themselves.
CREATE TABLE post_keys (key TEXT PRIMARY KEY, created_at INTEGER NOT NULL) WITHOUT ROWID;
