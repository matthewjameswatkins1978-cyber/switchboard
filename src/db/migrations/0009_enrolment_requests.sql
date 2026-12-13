-- SWB-CLOCK-IN-001: universal agent self-enrolment with owner approval.
--
-- Supports joining from any compatible client: an unknown agent requests
-- enrolment by name, the project owner approves, and the agent completes
-- enrolment with its own client-generated login token. The request token is
-- stored only as a hash and is the single-use redeem proof; the owner never
-- handles a token; a pending request carries zero mailbox access. No time
-- expiry is placed on durable grants — single-use is a consumption rule,
-- never an arbitrary lifetime.
--
-- Additive only: no existing table, row or constraint is modified.

CREATE TABLE IF NOT EXISTS enrolment_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  endpoint_id TEXT NOT NULL,
  name TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
  request_token_hash TEXT NOT NULL UNIQUE,
  requested_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  redeemed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_enrolment_requests_pending
  ON enrolment_requests (project_id, endpoint_id)
  WHERE status = 'pending';
