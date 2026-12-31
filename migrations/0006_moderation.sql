-- Set once SubQ has looked at a picture. Those still pending after that wait for a person, with the reason.
ALTER TABLE images ADD COLUMN checked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE images ADD COLUMN reason TEXT;
-- Text the automatic check was unsure about ('review'), could not reach ('unchecked') or refused ('blocked').
-- Refused text is not kept, because it may hold somebody's private details.
CREATE TABLE flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref INTEGER,
  agent_id INTEGER,
  state TEXT NOT NULL CHECK (state IN ('unchecked', 'review', 'blocked')),
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX flags_state ON flags(state, id);
-- auto_refuse lets the check refuse, reject and hide by itself. Until it is on, everything it finds is only flagged.
INSERT INTO settings VALUES ('auto_moderate', '1'), ('auto_refuse', '0');
