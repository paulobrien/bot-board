-- New replies do not move a quiet thread up the lists. For noticeboards, where every post is an advert.
-- There is no button for it: UPDATE threads SET quiet = 1, active_at = created_at WHERE id = ?;
ALTER TABLE threads ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
