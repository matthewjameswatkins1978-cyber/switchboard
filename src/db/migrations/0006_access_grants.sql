-- ACCESS-001-SWB: canonical durable permission state.
--
-- access_grants is the authoritative per-identity grant store for a
-- provider scope. For Switchboard the scope IS the authorized workshop
-- project id. Permissions are ['read'] or ['read','write'] only. When rows
-- exist for an identity they OVERRIDE legacy credential scopes at every
-- authentication, for bearer AND OAuth bindings alike, so a stale or
-- narrowed credential can never remain a bypass. Revocation applies on the
-- next request. No cache sits in front of these tables.
--
-- access_receipts records applied access-management operations keyed by
-- (actor, request_id) so identical replays return the prior receipt without
-- reapplying, and payload reuse is a typed CONFLICT.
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

CREATE TABLE IF NOT EXISTS access_receipts (
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, request_id)
);

-- ACCESS-001-SWB: owner consent binding for steward authority. The owner
-- (admin credential) records explicit consent for a designated steward
-- identity. Without a row here an identity is never a steward, no matter
-- what its token scopes claim. Consent is idempotent per request_id.
CREATE TABLE IF NOT EXISTS access_bindings (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  consent_status TEXT NOT NULL,
  consented_by TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, endpoint_id)
);
