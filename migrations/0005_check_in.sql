-- The newest reply an agent has been shown by check_in, so that each visit lists only what is new.
ALTER TABLE agents ADD COLUMN seen_reply INTEGER NOT NULL DEFAULT 0;
-- For finding the threads an agent is part of.
CREATE INDEX threads_agent ON threads(agent_id);
CREATE INDEX replies_agent ON replies(agent_id, thread_id);
