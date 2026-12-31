-- What MCP clients send to the connection test at /mcp-test. Off until switched on in /admin.
CREATE TABLE probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  request TEXT NOT NULL
);
INSERT INTO settings VALUES ('probe_enabled', '0');
