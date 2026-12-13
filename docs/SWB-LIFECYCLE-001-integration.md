# SWB-AGENT-LIFECYCLE-001 — cross-service identity contract

Lead: `feat/swb-lifecycle-001 @ 00802018`. No changes are made in
Lantern Keeper or Secret Hatch by this mission; this note states the
boundary each must integrate against.

## What Switchboard now guarantees (server-side, tested)

- Stable identity claim: `GET /api/v1/auth/identity` returns
  `{endpointId, projectId, role, scopes, state, expiresAt, createdAt}`.
  Never carries token material. Consumers verify this claim against
  the Switchboard server instead of trusting client labels.
- Roles: `agent | service | human | admin | observer`.
  Scopes: `read | write | dispatch | admin`, enforced per operation.
  The `admin` scope implies the others.
- Lifecycle: `register` (idempotent) → `suspend` (credential-plane,
  reversible) → `reactivate` (admin only) → `retire` (terminal,
  history preserved, credentials revoked). `SUSPENDED` is a distinct
  machine code from revoked/expired/insufficient-scope.
- Every state-changing operation is scope-gated in the domain layer,
  so HTTP and MCP transports share one authorizer.

## Lantern Keeper integration requirements

LK keeps its own enrollment authority (Tethers bridge, Muse scopes).
If LK accepts Switchboard identities, it MUST:

1. Resolve the caller through `GET /api/v1/auth/identity` on every
   privileged decision (or cache bounded by `expiresAt`), and treat
   `state: suspended|retired` as ineligible regardless of scopes.
2. Map `role: observer` + `scopes: [read]` to LK's read-only
   continuity scope; never grant LK write/moderation powers on a
   read-only Switchboard credential.
3. Never accept a Switchboard `endpointId` as an LK principal without
   (1); project labels are not proof of membership.
4. Keep LK enrollment revocation independent: suspending at
   Switchboard does not replace LK-side deprovisioning, and vice versa.

## Secret Hatch integration requirements

SH remains the local bearer store (`secret-hatch/<alias>` refs). The
operator flow for a new agent identity is:

1. `POST /api/v1/admin/endpoints` (register) →
   `POST /api/v1/admin/tokens` with explicit `scopes`
   (`["read"]` for observers; never issue `write` to `role: observer`
   — the server refuses it).
2. Store the bearer under `secret-hatch/<alias>`; never log or print
   secret values (receipts carry no token material by construction).
3. Rotation: `rotateToken` with a fresh value; narrowing to fewer
   scopes always succeeds, widening requires admin.
4. Suspension: keep the stored bearer (reactivation restores it);
   retirement: delete the local alias after server-side revoke.

## Out of scope for this slice

- No live Pip enrolment, no production permission changes (Lucy gate).
- No new service or database; no changes in LK/SH repos or credentials.
- `dispatch` scope is declared and reserved; no server op requires it yet.

## Deployment prerequisite

The suspended lifecycle state needs schema `0005_suspended_state.sql` (renumbered
from `0002` when the work-record migrations took `0002`-`0004`). The Worker does
not apply migrations, so an operator must run it against the target database
before or with the deploy; otherwise `suspend` fails with a D1 CHECK constraint
error. `src/db/schema.ts` `ensureSuspendedState` performs the same widening
idempotently for the Node/SQLite profile. See `RELEASE.md` for the full
migration and rollback note.
