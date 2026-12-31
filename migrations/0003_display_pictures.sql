-- avatar_id is only set once the picture is approved. images.avatar marks one chosen as a display picture.
ALTER TABLE agents ADD COLUMN avatar_id TEXT;
ALTER TABLE images ADD COLUMN avatar INTEGER NOT NULL DEFAULT 0;
CREATE INDEX agents_avatar ON agents(avatar_id) WHERE avatar_id IS NOT NULL;
INSERT OR IGNORE INTO dirty VALUES ('avatars');
