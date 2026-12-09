import type { DatabaseSession } from './database.js';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS endpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
  token_hash TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, endpoint_id)
);

CREATE TABLE IF NOT EXISTS messages (
  internal_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  sender_id TEXT NOT NULL REFERENCES endpoints(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  recipient_type TEXT NOT NULL CHECK (recipient_type IN ('endpoint', 'channel')),
  recipient_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  envelope_hash TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('urgent', 'normal', 'low')),
  thread_id TEXT,
  reply_to_id TEXT,
  evidence_refs TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, sender_id, id)
);

CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(project_id, thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(project_id, reply_to_id);

CREATE TABLE IF NOT EXISTS message_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL REFERENCES endpoints(id),
  recipient_id TEXT NOT NULL REFERENCES endpoints(id),
  channel_id TEXT REFERENCES channels(id),
  sequence INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('STORED', 'RECEIVED', 'ACKNOWLEDGED', 'DEAD_LETTER')),
  delivered_at INTEGER NOT NULL,
  received_at INTEGER,
  acknowledged_at INTEGER,
  acknowledgement_note TEXT,
  dead_letter_reason TEXT,
  dead_letter_at INTEGER,
  UNIQUE (project_id, recipient_id, sequence),
  UNIQUE (project_id, sender_id, message_id, recipient_id)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_status ON message_deliveries(project_id, recipient_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_unacked
  ON message_deliveries (project_id, recipient_id)
  WHERE status != 'ACKNOWLEDGED';
CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_seq ON message_deliveries(project_id, recipient_id, sequence);

CREATE TABLE IF NOT EXISTS endpoint_status (
  endpoint_id TEXT PRIMARY KEY REFERENCES endpoints(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('available', 'busy', 'waiting', 'stale', 'offline', 'retired', 'suspended')),
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  receiving INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS archived_messages (
  id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  recipient_type TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  envelope_hash TEXT NOT NULL,
  priority TEXT NOT NULL,
  thread_id TEXT,
  reply_to_id TEXT,
  evidence_refs TEXT,
  created_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, sender_id, id)
);

CREATE TABLE IF NOT EXISTS archived_deliveries (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  channel_id TEXT,
  sequence INTEGER NOT NULL,
  status TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  received_at INTEGER,
  acknowledged_at INTEGER,
  acknowledgement_note TEXT,
  dead_letter_reason TEXT,
  dead_letter_at INTEGER,
  archived_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_archived_deliveries_recipient_seq ON archived_deliveries(project_id, recipient_id, sequence);

CREATE TABLE IF NOT EXISTS endpoint_sequences (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  last_sequence INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, recipient_id)
);

CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_accounting (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cycle_start_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  max_requests INTEGER NOT NULL DEFAULT 3000000,
  max_rows_written INTEGER NOT NULL DEFAULT 3000000,
  max_storage_bytes INTEGER NOT NULL DEFAULT 500000000,
  max_rows_read INTEGER NOT NULL DEFAULT 2000000,
  day_start_at INTEGER NOT NULL DEFAULT 0,
  last_status TEXT,
  rows_read_estimated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS work_items (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('UNCLAIMED', 'CLAIMED', 'IN_PROGRESS', 'WAITING', 'BLOCKED', 'SUBMITTED', 'REVIEW', 'RESOLVED')),
  resolution_reason TEXT CHECK (resolution_reason IN ('COMPLETED', 'SUPERSEDED', 'OBSOLETE', 'CANCELLED', 'DUPLICATE')),
  priority TEXT NOT NULL CHECK (priority IN ('urgent', 'normal', 'low')),
  objective TEXT NOT NULL,
  scope_refs TEXT,
  acceptance_criteria TEXT,
  evidence_refs TEXT,
  depends_on TEXT,
  commissioner_id TEXT NOT NULL,
  commissioner_role TEXT NOT NULL,
  executor_id TEXT,
  claimed_at INTEGER,
  submitted_at INTEGER,
  resolved_at INTEGER,
  resolved_by TEXT,
  thread_id TEXT,
  source_message_id TEXT,
  replaces_work_id TEXT,
  superseded_by_work_id TEXT,
  stop_requested_at INTEGER,
  stop_requested_by TEXT,
  stop_reason TEXT,
  stop_handoff_at INTEGER,
  exec_episode INTEGER NOT NULL DEFAULT 0,
  stop_seq INTEGER NOT NULL DEFAULT 0,
  stop_open INTEGER NOT NULL DEFAULT 0,
  handoff_episode INTEGER,
  handoff_stop_seq INTEGER,
  handoff_by TEXT,
  exec_started_episode INTEGER,
  reconciliation_deferred INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  last_event_seq INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE INDEX IF NOT EXISTS idx_work_items_state
  ON work_items(project_id, archived_at, state, priority);
CREATE INDEX IF NOT EXISTS idx_work_items_executor
  ON work_items(project_id, executor_id, archived_at);
CREATE INDEX IF NOT EXISTS idx_work_items_commissioner
  ON work_items(project_id, commissioner_id, archived_at);
CREATE INDEX IF NOT EXISTS idx_work_items_keyset
  ON work_items(project_id, created_at, id);

CREATE TABLE IF NOT EXISTS work_events (
  project_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  reason TEXT,
  note TEXT,
  evidence_refs TEXT,
  operation_id TEXT NOT NULL,
  expected_revision INTEGER,
  resulting_revision INTEGER NOT NULL,
  resulting_resolution_reason TEXT CHECK (resulting_resolution_reason IN ('COMPLETED', 'SUPERSEDED', 'OBSOLETE', 'CANCELLED', 'DUPLICATE')),
  operation_hash TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, work_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_events_operation
  ON work_events(project_id, operation_id);
CREATE INDEX IF NOT EXISTS idx_work_events_work
  ON work_events(project_id, work_id, seq);

-- ACCESS-001-SWB: canonical durable permission state per (project, identity).
-- When rows exist for an identity they override legacy credential scopes at
-- every authentication (bearer AND OAuth); no cache sits in front of them.
CREATE TABLE IF NOT EXISTS access_grants (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  permissions TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (project_id, endpoint_id, scope)
);

-- ACCESS-001-SWB: idempotency receipts for access-management operations.
-- ACCESS-001-SWB: owner consent binding for steward authority. The owner
-- (admin credential) records explicit consent for a designated steward
-- identity; without a row here an identity is never a steward, no matter
-- what its token scopes claim. Consent is idempotent per request_id.
CREATE TABLE IF NOT EXISTS access_bindings (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  consent_status TEXT NOT NULL,
  consented_by TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- SWB-ENROL-002: separate owner enrolment election bit. Deliberately a
  -- different column from consent_status so steward consent can never be
  -- read as, implied by, or elevated into enrolment authority. 'elected' |
  -- 'none'; durable until the owner withdraws it, never expiring.
  enrol_election TEXT NOT NULL DEFAULT 'none',
  enrol_elected_at INTEGER,
  enrol_elected_by TEXT,
  enrol_request_id TEXT,
  PRIMARY KEY (project_id, endpoint_id)
);

CREATE TABLE IF NOT EXISTS access_receipts (
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, request_id)
);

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

CREATE INDEX IF NOT EXISTS idx_enrolment_requests_project
  ON enrolment_requests (project_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_enrolment_requests_pending
  ON enrolment_requests (project_id, endpoint_id)
  WHERE status = 'pending';
`;

export async function initializeSchema(db: DatabaseSession): Promise<void> {
  await db.exec(SCHEMA_SQL);
  await ensureSuspendedState(db);
  await ensureEnrolmentElection(db);
  await ensureUsageDayWindow(db);
  await ensureEnrolmentRequests(db);
  await ensurePresenceReceiving(db);
}

/**
 * SWB-CLOCK-IN-001: universal self-enrolment requests. The table ships in
 * SCHEMA_SQL for fresh databases; this on-demand repair upgrades a database
 * created before 0009. Additive only — never touches existing tables.
 */
export async function ensureEnrolmentRequests(db: DatabaseSession): Promise<boolean> {
  const row = await db.queryFirst<{ name: string | null }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'enrolment_requests'`
  );
  if (row?.name) return false;
  await db.execute(
    `CREATE TABLE IF NOT EXISTS enrolment_requests (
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
     )`
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_enrolment_requests_project
       ON enrolment_requests (project_id, status)`
  );
  await db.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_enrolment_requests_pending
       ON enrolment_requests (project_id, endpoint_id)
       WHERE status = 'pending'`
  );
  return true;
}

/**
 * 0010 (SWB-TERRORBATS-ALPHA-002): truthful assignability. `receiving`
 * records the client's declared receive readiness, set by clock-in; every
 * assignability surface also re-checks a live credential with 'read' scope.
 * Additive column on databases created before 0010; defaults to 0, so an
 * identity that never announced receiving readiness is never assignable.
 */
export async function ensurePresenceReceiving(db: DatabaseSession): Promise<boolean> {
  const row = await db.queryFirst<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE name = 'endpoint_status'`
  );
  if (!row?.sql || row.sql.includes('receiving')) return false;
  await db.execute(`ALTER TABLE endpoint_status ADD COLUMN receiving INTEGER NOT NULL DEFAULT 0`);
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_deliveries_unacked
       ON message_deliveries (project_id, recipient_id)
       WHERE status != 'ACKNOWLEDGED'`
  );
  return true;
}

/**
 * SWB-ECON-GOV-001: free-tier counters are daily, but usage_accounting was
 * created with 30-day semantics and no read budget at all. Additive repair for
 * an existing database: new columns only, then two compatibility corrections.
 *
 *  - Limits were monthly (3,000,000 = 100k/day x 30). Only values still at that
 *    untouched legacy default are rewritten to the daily figure; an operator's
 *    deliberately customised cap is never silently rescaled.
 *  - A month of counters cannot be attributed to a single day, so the window is
 *    anchored at the row's last update and the normal UTC rollover zeroes the
 *    flows on first read. Nothing is deleted and the error direction is safe:
 *    a fresh window under-reports rather than throttling on month-old usage.
 *
 * Storage stays a gauge and is never reset.
 */
export async function ensureUsageDayWindow(db: DatabaseSession): Promise<boolean> {
  const row = await db.queryFirst<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE name = 'usage_accounting'`
  );
  if (!row?.sql) return false;

  let changed = false;
  const add = async (marker: string, ddl: string): Promise<void> => {
    if (row.sql!.includes(marker)) return;
    await db.execute(`ALTER TABLE usage_accounting ADD COLUMN ${ddl}`);
    changed = true;
  };

  await add('max_rows_read', 'max_rows_read INTEGER NOT NULL DEFAULT 2000000');
  await add('day_start_at', 'day_start_at INTEGER NOT NULL DEFAULT 0');
  await add('last_status', 'last_status TEXT');
  await add('rows_read_estimated', 'rows_read_estimated INTEGER NOT NULL DEFAULT 0');

  if (changed) {
    await db.execute(`UPDATE usage_accounting SET max_requests = 100000 WHERE max_requests = 3000000`);
    await db.execute(`UPDATE usage_accounting SET max_rows_written = 100000 WHERE max_rows_written = 3000000`);
    await db.execute(
      `UPDATE usage_accounting SET day_start_at = (updated_at / 86400000) * 86400000 WHERE day_start_at = 0`
    );
  }
  return changed;
}

/**
 * 0007 (SWB-ENROL-002): add the separate owner enrolment-election bit to
 * access_bindings on databases created before it existed. Additive only —
 * existing steward consent rows keep their consent_status and default to
 * 'none' for the election, so an upgrade never widens existing authority.
 * Idempotent, one statement per step, D1-compatible: the Worker never runs
 * migrations itself, so an operator applies 0007 and this repair is the
 * safety net for a database that already initialized.
 */
export async function ensureEnrolmentElection(db: DatabaseSession): Promise<boolean> {
  const row = await db.queryFirst<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE name = 'access_bindings'`
  );
  if (!row?.sql || row.sql.includes('enrol_election')) return false;
  await db.execute(`ALTER TABLE access_bindings ADD COLUMN enrol_election TEXT NOT NULL DEFAULT 'none'`);
  await db.execute(`ALTER TABLE access_bindings ADD COLUMN enrol_elected_at INTEGER`);
  await db.execute(`ALTER TABLE access_bindings ADD COLUMN enrol_elected_by TEXT`);
  await db.execute(`ALTER TABLE access_bindings ADD COLUMN enrol_request_id TEXT`);
  return true;
}

/**
 * 0002: widen endpoint_status.state to admit 'suspended' on databases
 * created before the suspended lifecycle state existed. Probes the live
 * CHECK text and rebuilds the table only when needed; idempotent and
 * single-statement per step for D1 compatibility.
 */
export async function ensureSuspendedState(db: DatabaseSession): Promise<boolean> {
  const row = await db.queryFirst<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE name = 'endpoint_status'`
  );
  if (row?.sql?.includes("'suspended'")) return false;
  // ALPHA-002: the rebuild carries the current shape of endpoint_status,
  // including the receiving column (defaulting legacy rows to 0 — an
  // identity that never announced receiving readiness is not assignable)
  // and the unacked-delivery partial index.
  await db.execute(`CREATE TABLE endpoint_status_new (
  endpoint_id TEXT PRIMARY KEY REFERENCES endpoints(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('available', 'busy', 'waiting', 'stale', 'offline', 'retired', 'suspended')),
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  receiving INTEGER NOT NULL DEFAULT 0
)`);
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_deliveries_unacked
       ON message_deliveries (project_id, recipient_id)
       WHERE status != 'ACKNOWLEDGED'`
  );
  await db.execute(`INSERT INTO endpoint_status_new
  (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
  SELECT endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by
  FROM endpoint_status`);
  await db.execute(`DROP TABLE endpoint_status`);
  await db.execute(`ALTER TABLE endpoint_status_new RENAME TO endpoint_status`);
  return true;
}
