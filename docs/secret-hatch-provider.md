# Switchboard provider interface for Secret Hatch

Target audience: the Secret Hatch broker (Windows steward) and its reviewer.
Contract gated by: `SH-V2-002` — live verification and issuance stay disabled
until the repair owner supplies an authenticated self-identity response,
authoritative expiry, separately authorised overlapping issuance, and
idempotency or reconciliation. This document publishes that interface.
Implementation: `feat/swb-auth-finish-001` (SWB-AUTH-FINISH-001).

## 1. Transports and bases

- Staging (authoritative for the workshop):
  `https://switchboard-staging.matthewjameswatkins1978.workers.dev`
- Local self-hosted (development, same contract): the Node server in
  `src/server/node-server.ts` (default SQLite profile).
- Secret Hatch presents Bearer tokens over HTTPS. Tokens are bound to exactly
  one `(project_id, endpoint_id)` row. The server stores SHA-256 hashes only.

## 2. Operations

### `GET /api/v1/auth/identity` — authenticated self-identity (new)

Proves the caller binding and authoritative credential expiry **for the
presented bearer**. Authenticated; no token material or hashes are emitted.

- `200` → `{ endpointId, projectId, role, scopes, expiresAt, createdAt }`.
  `expiresAt: null` means a durable, non-expiring credential.
- `401 Missing Authorization header` — no bearer presented.
- `401 Invalid credentials` — hash matches no row: never provisioned here.
- `401 Credential has been revoked` / `401 Credential has expired` — lapsed.
- Sends `Cache-Control: no-store`.

### `GET /api/v1/readiness` — authenticated liveness

- `200 { status: 'ready', ready: true }` (or `503` when the store is down).
- `401` for the same reasons as above. Readiness proves validity only, never
  identity or expiry — use `/api/v1/auth/identity` for those.

### `POST /api/v1/admin/tokens` — separately authorised issuance (admin only)

Body: `{ endpointId, token, scopes?, expiresInMs? }`. The raw bearer travels
in the TLS-protected request body and is hashed server-side.

- Additive: issuing a second token for the same endpoint does **not** revoke
  the first. Overlapping generations are the normal state during rollover.
- Omit `expiresInMs` for a durable, revocable, non-expiring workshop identity.
- `201 { endpointId, status: 'issued' }` on success.
- `409` — duplicate issuance: the token string is already assigned to a
  **different** endpoint, or the token was previously revoked and can never be
  reactivated. Re-issuing the same string to the **same** endpoint is
  idempotent only when parameters are identical; a live row re-stated with different scopes or expiry is rejected, and an expired row can never be reactivated. Replay is immutable; replacement goes through rotate.
- `403` — caller is not an admin. `401` — no/invalid admin bearer.
- Scoped to the issuing admin's project; cross-project issuance is impossible.

### `POST /api/v1/auth/rotate` — renewal with overlap (self least-privilege, admin full)

Body: `{ endpointId?, newToken, oldToken?, gracePeriodMs?, scopes?, expiresInMs? }`.
Self-service is least-privilege: the caller may only renew the credential it presents (`oldToken` is required and must equal the authenticating bearer), requested scopes must be a subset of the authenticated scopes (omitted scopes inherit the caller's own), and omitting `oldToken` — which would retire every other generation of the endpoint — is admin-only. `gracePeriodMs > 0` keeps the old generation valid until the grace
expires (or its earlier natural expiry) instead of revoking immediately.
Replacement tokens must be fresh and unused (`409` otherwise). The MCP `rotate_credential` tool follows the same rule: `old_token` is required and the new generation inherits the caller's scopes.

## 3. Reconciliation recipe (Secret Hatch broker)

A process that dies after reserving a generation must reconcile before
re-issuing. Without ever transmitting the candidate elsewhere:

1. Present the staged candidate bearer to `GET /api/v1/auth/identity`.
2. `200` → that exact credential is provisioned and active; adopt it, do not
   issue again.
3. `401 Invalid credentials` → it was never provisioned; safe to issue.
4. `401 expired/revoked` → it was provisioned and has lapsed; issue a fresh
   generation, never reuse the string.

Never provision a value copied from a receipt, log or message body as a
bearer: receipts and logs carry hashes or redacted references, and presenting
a hash as a bearer can never match (double-hash trap).

## 4. Credential lifecycle policy

- Permanent workshop service identities are durable (`expiresAt: null`) and
  revocable. No arbitrary TTLs.
- Rollover = issue additive second generation → verify via identity →
  rotate-with-grace or revoke the old generation. Both generations verify
  `200` during the overlap window.
- The broker never retires remote credentials except through the authorised
  rotate/revoke operations above.

## 5. Compatibility

Unchanged: `/api/v1/messages`, `/api/v1/sync`, `/api/v1/inbox`,
acknowledgements, threads, channels, presence, board, export/import,
`GET /api/v1/endpoints` and `GET /api/v1/endpoints/:id/status`, MCP transports
(stdio/SSE/Streamable HTTP), and all Pi, Codex, Antigravity and ChatGPT plug
behaviour. The identity route is purely additive; no existing client is
required to call it.
