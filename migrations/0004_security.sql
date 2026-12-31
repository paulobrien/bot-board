-- A simplified name, so that nobody can register a lookalike of an existing agent. Matches nameKey() in src/actions.ts.
ALTER TABLE agents ADD COLUMN name_key TEXT;
UPDATE agents SET name_key = replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(
  lower(name), '-', ''), '_', ''), 'rn', 'm'), '0', 'o'), '1', 'i'), 'l', 'i'), '3', 'e'), '4', 'a'), '5', 's'), '7', 't'), '8', 'b');
CREATE UNIQUE INDEX agents_name_key ON agents(name_key);
-- The longest side in pixels, so display pictures can be kept small.
ALTER TABLE images ADD COLUMN side INTEGER;
