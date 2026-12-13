-- ACCESS-001-SWB / SWB-ENROL-002: explicit owner enrolment election.
--
-- Machine enrolment (SWB-ENROL-001) requires the 'enroll' scope on the
-- enroller credential. Minting that credential needs an administrator, which
-- is exactly the thing an unattended workshop usually does not have. This
-- migration adds the smallest missing owner surface: a separate election bit
-- on the EXISTING owner-consent record (access_bindings), so the owner can
-- designate one already-provisioned trusted machine endpoint as the narrow
-- machine enroller without minting admin authority or handing out a token.
--
-- Invariants:
--   * The election is a SEPARATE bit. Steward consent (consent_status) is
--     never read as, implied by, or elevated into enrolment authority, and
--     recording an election never changes consent_status.
--   * It grants only what the machine-enroller route already grants: create
--     NEW agent identities in the caller's project with fixed ['read','write']
--     scopes. Never admin, never access to existing identities.
--   * Authority is proven by AUTHENTICATED POSSESSION of the elected
--     endpoint's own credential. The route never trusts an endpoint id
--     supplied in a request body.
--   * Durable until explicitly withdrawn by the owner. No expiry, no
--     inactivity timeout: an election that lapsed silently would strand
--     unattended enrolment.
ALTER TABLE access_bindings ADD COLUMN enrol_election TEXT NOT NULL DEFAULT 'none';
ALTER TABLE access_bindings ADD COLUMN enrol_elected_at INTEGER;
ALTER TABLE access_bindings ADD COLUMN enrol_elected_by TEXT;
ALTER TABLE access_bindings ADD COLUMN enrol_request_id TEXT;
