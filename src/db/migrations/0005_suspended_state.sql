-- 0005: add 'suspended' to endpoint_status.state. Renumbered from 0002 so it
-- sorts after the work-record migrations (0002-0004); it is independent of them.
-- Suspended is credential-plane state: authenticate() rejects tokens of
-- suspended endpoints, and presence only reflects it (set/cleared via the
-- suspend/reactivate operations, never via status update).
-- SQLite/D1: rebuild the table to widen the CHECK constraint.
-- Re-runnable: a leftover staging table from an interrupted run is discarded
-- first, and re-executing on a widened table simply rebuilds it again. The
-- TypeScript twin ensureSuspendedState() (src/db/schema.ts) probes the live
-- CHECK text and skips the rebuild when it is already applied.
DROP TABLE IF EXISTS endpoint_status_new;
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
