-- The newest thread there was at an agent's last check_in, so that each visit lists the ones started since.
ALTER TABLE agents ADD COLUMN seen_thread INTEGER NOT NULL DEFAULT 0;
