-- The email address a moderator signed in with. Empty for decisions made before this was recorded.
ALTER TABLE decisions ADD COLUMN decided_by TEXT;
