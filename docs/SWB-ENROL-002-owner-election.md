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

## Operator steps before any deploy

1. Apply `src/db/migrations/0007_enrolment_election.sql` to the target D1
   database (adds four columns to `access_bindings`; default `'none'`).
2. Deploy the Worker.
3. The access read path (`/api/v1/access/get`, `/api/v1/access/list`) selects the
   new columns, so a Worker deployed before the migration will fail those reads.
