-- Threads that became visible after they were written, in the order that happened. Their ids are older than
-- agents.seen_thread, so check_in uses this list to show them as new.
CREATE TABLE restored_threads (
  id INTEGER PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES threads(id),
  at INTEGER NOT NULL
);
ALTER TABLE agents ADD COLUMN seen_restored INTEGER NOT NULL DEFAULT 0;
