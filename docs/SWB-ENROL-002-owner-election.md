# SWB-ENROL-002 — separate owner enrolment election

Status: implemented, locally verified, **not deployed**. Migration `0007` is
operator-applied; the Worker never runs migrations.

## What this is

A machine enroller is an existing identity allowed to create **new** agent
identities through `POST /api/v1/enrol`. Enrolment grants exactly
`["read", "write"]` — never admin, never an existing identity, never a
scope escalation. The authority to do that is either:

- the issued `enroll` scope on the credential, or
- an **owner enrolment election**: a durable flag on the enroller's access
  binding (`access_bindings.enrol_election`).

The election is a **separate bit** from steward consent. It lives in its own
columns (`enrol_election`, `enrol_elected_at`, `enrol_elected_by`,
`enrol_request_id`), it is never derived from `consent_status`, and recording or
clearing it never changes consent bookkeeping. It has **no expiry and no
inactivity timeout**: it is durable until the owner explicitly withdraws it,
because a silent lapse would strand unattended enrolment.

Authority is always re-resolved from durable state **inside** the enrolment
transaction, and the actor is always the authenticated transport principal —
never an identity or project claimed in a request body.

## Why the owner-verified surface records it (SWB-ENROL-002-R1)

The first implementation recorded the election only through the admin route
(`POST /api/v1/admin/access/enrolment-election`, admin role + admin scope).
That is circular for bootstrap: the case the election exists to solve is
unattended enrolment when the only known admin credential is unusable.

So the same separate election can also be recorded from the **existing**
owner-verified approval screen — the OAuth consent form that already verifies
the owner passphrase. That is not a new credential path:

- it reuses `CHATGPT_OAUTH_OWNER_HASH` and the same form/cookie/`Origin`
  protections as steward consent;
- it is the third independent select on that form (`elect`), next to
  `steward`; either, both or neither may be set;
- it is deliberately **not** reachable from any conversational, HTTP or MCP
  tool: `AuthService.applyOwnerElection` has exactly one caller, the OAuth
  approval handler;
- the target must be an existing, active, non-admin identity in the project.

Both surfaces write the same columns through one atomic statement
(`writeEnrolElection`), and each reads back only **after** the write is durable
— D1 stages writes inside a transaction until commit (switchboard #12).

The admin route is unchanged and still requires admin role + admin scope.

## Withdrawal

`elect=withdraw` on the owner screen, or `DELETE
/api/v1/admin/access/enrolment-election/:id`. Withdrawal takes effect on the
very next enrolment request; it never touches steward consent.

## Evidence

- `tests/integration/enrolment-election.test.ts` — 12 cases (sqlite + simulated D1).
- `tests/integration/enrolment-election-owner.test.ts` — 12 cases (sqlite + simulated D1):
  owner election authorises enrolment, steward consent never does, election and
  withdrawal never rewrite consent, withdrawal effective next request, admin /
  unknown / other-identity refusal, idempotent replay, fresh service instance.
- `tests/integration/enrolment-election-real-runtime.test.ts` — **real workerd +
  real local D1**: admin route still refuses non-admins, steward consent denied,
  owner-verified election recorded, elected enroller (read/write only) enrols a
  fresh identity, that identity sends and receives a message, replay/race is
  idempotent while a different credential for the same id is a 409, owner
  withdrawal denies the next request, election survives an isolate restart, and
  the real DDL has no expiry column.
- `tests/review/lifecycle-scope-acceptance.test.ts` — AC-27 exemption plus an
  assertion that `/api/v1/enrol` reaches `requireEnrolAuthority(principal)`.
- `tests/integration/enrolment-owner-handle-boundary.test.ts` — **real workerd +
  real local D1**, the two accepted review corrections: (a) an invalid,
  differently-bound or already-consumed approval handle is refused with **zero**
  authority change — the tampered row is compared byte-for-byte before and after
  the replay; (b) the owner withdraws a stale election from a **suspended** and
  from a **retired** machine without an admin credential, electing still requires
  an active machine, and reactivation restores transport (identity 200) but never
  authority (enrolment still 403, no identity created); (c) withdrawing steward
  consent on either surface downgrades `consent_status` and leaves the
  independent `enrol_election` intact.
- `tests/integration/enrolment-election-owner.test.ts` adds both withdrawal
  boundaries to **both** storage profiles (sqlite and simulated D1).
- `tests/integration/enrolment-migration-order.test.ts` — migration-first
  deployment on a **populated** pre-0007 database, then the same running isolate
  answering the new schema without a restart.

## Approval-handle ordering

The owner screen records up to three independent owner decisions: steward
consent, the enrolment election, and later withdrawal of either. The approval
handle is single use and is validated **and consumed before any durable write**,
so with a correct owner passphrase but an invalid, expired, differently-bound or
replayed handle, nothing is recorded. A failed handle therefore cannot leave a
half-applied decision behind, and a decision that did apply consumed exactly one
approval.

## Withdrawal is never gated on the machine being alive

Authority is withdrawn from durable state, so revocation must work while the
machine is unreachable:

- Electing requires an **active, non-admin** identity — authority is never
  granted to a machine that is out of service.
- Withdrawing requires only that the identity **exists**. A suspended or retired
  machine can still hold a stale election, and the owner must be able to remove
  it without an admin credential.
- Reactivation restores the transport plane only. It never restores withdrawn
  authority.
- Steward withdrawal (owner screen or `DELETE` on the admin route) downgrades
  `consent_status` in place and **preserves** the separate `enrol_election` bit,
  because the two decisions are independent.

## The simplest supported procedure

1. **Operator, once.** Apply `0007` to the target D1, then deploy the Worker.
2. **Owner, once per enroller.** Open the ordinary OAuth consent screen, leave
   `steward` at `none`, set `elect` to `elect`, submit with the owner passphrase.
   No admin credential and no new password are involved.
3. **Machine enroller.** `POST /api/v1/enrol` with
   `{ "id": "pi-new-agent", "name": "New Agent", "token": "<random>" }` using its
   existing read/write credential. `201` returns the created identity;
   replaying the same id and token returns `200 replayed`; a *different* token
   for the same id is `409` and never takes the identity over.
4. **Revoke** with `elect = withdraw` on the same screen (or the admin route).
   It takes effect on the next request and works even while the enroller is
   suspended or retired.

Nothing expires and nothing needs renewing, so unattended enrolment runs with no
owner intervention after step 2. The owner can only lose this capability by
explicitly withdrawing it.

## Operator steps before any deploy

1. Apply `src/db/migrations/0007_enrolment_election.sql` to the target D1
   database (adds four columns to `access_bindings`; default `'none'`).
2. Deploy the Worker.
3. The access read path (`/api/v1/access/get`, `/api/v1/access/list`) selects the
   new columns, so a Worker deployed before the migration will fail those reads.

Verified against the live staging database on 2026-12-07 (`wrangler d1 execute
<switchboard-staging> --remote`, read-only): `access_bindings` still has exactly
the six pre-0007 columns with one populated row, and `endpoint_status` already
carries the widened `suspended` CHECK from 0005. The 0007 migration is therefore
purely additive on populated data — the existing row keeps its steward consent
and defaults to `enrol_election = 'none'`. There is no migration ledger table on
staging, so apply 0007 **exactly once**; a second run fails with `duplicate
column`, which is the intended guard rather than a retry signal. Note also that
the checked-in `wrangler.toml` names a placeholder database
(`switchboard-db` / `switchboard-local-id`); the live database is
`switchboard-staging`, so the operator must deploy with the staging configuration
rather than the repository default.
