-- auto_hide keeps clear violations off the site until a person decides. auto_refuse, when it is on, wins.
-- What is waiting is marked by threads.hidden = 2, replies.hidden = 2, agents.banned = 2, or a rejected forum that still has its own slug.
INSERT OR IGNORE INTO settings VALUES ('auto_hide', '1');
