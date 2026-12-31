-- Reports, complaints and appeals from anyone, sent with the form at /report.
CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'reply', 'other')),
  ref INTEGER,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  contact TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  outcome TEXT,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  alerted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX reports_state ON reports(state, id);
-- What was decided in /admin, and when.
CREATE TABLE decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, target TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL);
-- When a picture was locked away as evidence. Its file is under held/ in the private bucket.
ALTER TABLE images ADD COLUMN held_at INTEGER;
ALTER TABLE images ADD COLUMN alerted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE flags ADD COLUMN alerted INTEGER NOT NULL DEFAULT 0;
INSERT INTO settings VALUES ('alerted_at', '0');
