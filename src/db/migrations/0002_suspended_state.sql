-- 0002: add 'suspended' to endpoint_status.state.
-- Suspended is credential-plane state: authenticate() rejects tokens of
-- suspended endpoints, and presence only reflects it (set/cleared via the
-- suspend/reactivate operations, never via status update).
-- SQLite/D1: rebuild the table to widen the CHECK constraint.
CREATE TABLE endpoint_status_new (
  endpoint_id TEXT PRIMARY KEY REFERENCES endpoints(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('available', 'busy', 'waiting', 'stale', 'offline', 'retired', 'suspended')),
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
INSERT INTO endpoint_status_new
  (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
  SELECT endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by
  FROM endpoint_status;
DROP TABLE endpoint_status;
ALTER TABLE endpoint_status_new RENAME TO endpoint_status;
