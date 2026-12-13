# SWB-LIFECYCLE-001 — independent threat model and acceptance design

Status: reviewer artefact, draft 1. Author: Pi #2 (independent reviewer), not the implementer.
Base revision reviewed: `a9fb6d472682219b7ddffe9c600c244b68d655d8` (branch `review/swb-lifecycle-001`).
Lead implementation: `D:/Projects/wt-switchboard-lifecycle`, branch `feat/swb-lifecycle-001`. No shared files.

Baseline evidence (my own run, this worktree): `npx vitest run` → **24 files, 105 tests passed** on the base SHA.

Purpose: falsify the lifecycle/authority claim, not to restate the design. Everything below was
checked against the code, not taken from the lead's audit summary. Where a claim could not be
verified, it is marked UNVERIFIED.

---

## 1. Assets and trust boundaries

| Asset | Why it matters |
| --- | --- |
| Message bodies and delivery records | Durable coordination truth; unreadable-loss is unrecoverable |
| Receipts / acknowledgements | Only evidence that a recipient durably recorded delivery |
| Credentials (token hashes, scopes, expiry) | The sole basis of identity and authority |
| Endpoint lifecycle (active/suspended/retired) | Determines whether an identity may act at all |
| Channel membership | Determines historical private-message visibility |
| Admin surface (retire, backups, housekeeping, token issue) | Can destroy or resurrect identity |

Boundaries: unauthenticated network → HTTP (`src/http/app.ts`) → domain (`src/core/service.ts`);
HTTP + MCP (`src/mcp/mcp-server.ts`) → same domain; domain → storage adapter (D1 / node:sqlite);
operator/agent harness → CLI/plug (`src/plug`, `bin/sb.js`).

## 2. Verified current-state findings

- **F1 (authority not enforced).** Scopes are persisted on `credentials` and surfaced on
  `AuthPrincipal`, but the only reads of a principal's scopes are issuance subset check
  (`src/http/app.ts:375`) and MCP rotate narrowing (`src/mcp/mcp-server.ts:258`). No route or MCP
  tool gates `send`/`ack`/`status` on `write`. Consequence: a `['read']` credential can send.
  Evidence: `tests/review/lifecycle-scope-acceptance.test.ts` AC-01/02/03/08 (red on base).
- **F2 (suspend is unrepresentable safely).** `EndpointState` is
  `available|busy|waiting|stale|offline|retired` (`src/core/types.ts:4`), and `updateStatus`
  (`src/core/service.ts:989-1033`) upserts state with no lifecycle guard. Any suspension encoded
  purely as presence state is self-clearable by the holder of a still-valid token.
- **F3 (retire is a presence write with destructive side effects).** `retireEndpoint`
  (`src/core/service.ts:1662-1714`) sets presence `retired`, revokes credentials, deletes
  `channel_members`, and dead-letters pending `STORED` deliveries.
- **F4 (resurrection without audit).** `issueToken` (`src/auth/auth-service.ts:140-215`) validates
  only the credential row; it never consults endpoint lifecycle. An admin can mint a working
  credential for a retired endpoint while presence says `retired`. Evidence: AC-10 (red on base).
- **F5 (self-retire).** Retire permits `principal.endpointId === target`; an agent can terminally
  retire its own identity. Evidence: AC-12 (red on base).
- **F6 (narrowing is cosmetic).** `rotateToken` accepts an arbitrary scope list
  (`src/auth/auth-service.ts:243`) and the HTTP route constrains non-admins to `scopes ⊆ principal.scopes`
  (`src/http/app.ts:375-380`). Narrowing therefore *succeeds* on base — but because no route enforces
  `write`, the narrowed credential still sends (verified: rotate to `['read']` returned 200 and the next
  send returned 201). Downward-only incident response is meaningless until the write gate exists.
  RECTIFIED: an earlier revision of this note claimed the engine refused narrowing; that was wrong —
  `auth-service.ts:177-200` is `issueToken`'s idempotent-replay guard, not rotation. Evidence: AC-09.
- **F7 (client-visible error conflation).** Revoked/expired return `UNAUTHORIZED` 401; permission
  failures return `FORBIDDEN` 403; there is no distinct suspended signal, so adapters cannot
  separate "wait" from "re-authenticate".

## 3. Threats (attack → required control → test)

| ID | Attack | Control required | Test |
| --- | --- | --- | --- |
| T1 | Read-only credential sends or acknowledges | `write` gate on send/ack/sync-outgoing | AC-01, AC-02 |
| T2 | Read-only credential rewrites presence or channel membership | `write` gate on status-update/channel-mutate | AC-03, AC-08 |
| T3 | Admin *role* with read-only *scopes* performs admin writes | admin ops require admin role **and** `admin` scope | AC-06 |
| T4 | Enforcement implemented in HTTP only, leaving MCP tools open | single domain authorizer consumed by both | AC-13 (matrix, deferred) |
| T5 | New route/tool added without a gate | default-deny declaration + coverage guard test | AC-14 (deferred) |
| T6 | Lockout: observer over-restricted and cannot read | read ops remain allowed for `read` | AC-04, AC-05 |
| T7 | Suspended endpoint clears its own suspension | suspension enforced on the credential/auth plane, presence read-only | AC-15 (deferred) |
| T8 | Retired identity resurrected by token issuance | lifecycle check in issuance/rotation | AC-10 |
| T9 | Terminal state overwritten by `updateStatus` | lifecycle states not writable via presence API | AC-16 (deferred) |
| T10 | Self-retirement orphans a looping agent | retire is admin-only; self-suspend allowed | AC-12 |
| T11 | Privilege retention during incident response (narrowing without effect) | downward-only rotation **plus** an enforced write gate | AC-09 + AC-01 |
| T12 | Retire silently destroys in-flight messages/membership | documented drain-then-retire; retirement preserves history | AC-11, AC-17 (deferred) |
| T13 | Scope check leaks existence across projects | project binding precedes scope check | AC-18 (existing coverage) |
| T14 | Adapter retry storm on suspension | distinct codes: 401 revoked/expired, 403 SUSPENDED, 403 FORBIDDEN+scope | AC-19 (deferred) |

## 4. Acceptance criteria for the slice

Must pass on the lead's branch (both storage profiles where applicable):

1. AC-01..AC-08, AC-10, AC-12 — written now, executable against stable routes, expected red on base.
2. AC-09 — downward-only rotate; new credential effective, privileges **actually** reduced (this
   requires AC-01's gate: on base the rotate succeeds but write is still permitted).
3. AC-11 — retired bearer rejected; retirement preserves message history records.
4. AC-13/14 — MCP tool `send`/`ack`/`retire` obey the same authorizer; every registered route and
   MCP tool has a declared required scope (coverage guard fails on an undeclared route).
5. AC-15/16/19 — suspend/reactivate end-to-end: suspended bearer rejected with a distinct code,
   presence reflects suspension without granting recovery, reactivation restores exactly the
   prior scopes (no escalation by reactivation).
6. AC-17 — drain-then-retire: pending deliveries are explicit (drained or dead-lettered with a
   reason), never silently lost; channel membership removal is documented and observable.
7. Both storage profiles (`node:sqlite` and miniflare/D1) for the scope matrix and lifecycle
   transitions; fake clock for expiry; fault injection for the authorizer's failure path.

## 5. Deferred / not claimed

- Suspend/reactivate route names, codes and payloads are not yet published by the lead; AC-15/16/19
  and the coverage guard are specified but intentionally **not** written as failing tests yet, to
  avoid inventing a contract the implementer never agreed to.
- `dispatch` scope is reserved and unwired; it must be documented as reserved, not silently accepted
  as a synonym for `write`.
- No claim is made about hosted (D1) behaviour until the same tests run against the D1 profile.
- Independent adversarial review cannot substitute for a real two-host exchange; no delivery, wake
  or security claim will be made from mock-only evidence.

## 6. Review method

1. Read the lead's diff against the base SHA; verify each gate exists in the domain layer, not only
   in the HTTP adapter.
2. Run the acceptance suite on the lead's SHA; record actual output.
3. Attempt by-hand bypasses: direct MCP tool calls, sync-with-outgoing under a read credential,
   presence overwrite of a suspended/retired endpoint, issuance to a retired endpoint,
   cross-project target ids.
4. Report findings with file:line evidence. Never merge, never edit the lead's branch.

## 7. Verification against the implementation slice

Target: `feat/swb-lifecycle-001` @ `0080201834fe074a7800c1911745bbd2ee755677`
("server-side scope enforcement, suspend/reactivate, observer role"). Read-only probe worktree,
detached at that SHA; the lead's branch and worktree were never modified.

Commands actually run in the probe worktree:

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| `npx vitest run` (whole repository, with this suite added) | 148 passed, 2 failed, 150 total |
| `npx vitest run tests/review/lifecycle-scope-acceptance.test.ts` | **21 passed, 2 failed**, in **both** storage profiles |

The lead's reported 127/127 reproduces exactly: 148 passed − 21 of mine = 127, with no failure
originating in the lead's own tests.

### 7.1 Status change since the base revision

On base `a9fb6d4`, 9 of these acceptance tests were red (§5). On `0080201`, 21 of 23 are green:

- **Scope enforcement** — AC-01/02/03/08 (send, ack, presence, channel mutation) now return
  `403 FORBIDDEN` with the required scope named; AC-04/05 (inbox, message read) still succeed, so
  the gate does not over-restrict.
- **Transport parity** — AC-13 (`send_message` over a real MCP client/InMemoryTransport) and
  AC-13b (`retire_endpoint` refuses a non-admin write credential) confirm the domain authorizer,
  not a route middleware, is what gates MCP.
- **Lifecycle** — AC-10 (issuance refuses a retired endpoint), AC-11 (retired bearer rejected),
  AC-12 (no self-retire), AC-15 (`SUSPENDED` 403 then works again after reactivation), AC-16
  (presence cannot clear a suspension; `suspended`/`retired` are refused by `PUT /api/v1/status`),
  AC-21 (self-suspend allowed, self-reactivate refused, admin reactivate restores the credential).
- **Error discrimination** — AC-19: revoked → `401 UNAUTHORIZED`, suspended → `403 SUSPENDED`,
  insufficient scope → `403 FORBIDDEN` naming the scope. A client can now distinguish re-auth from
  wait-and-retry from wrong-identity.
- **Observer** — AC-00 (role exists) and AC-20 (issuance for an `observer` endpoint refuses any
  scope beyond `read`, `src/auth/auth-service.ts:20`).
- **Sync** — AC-18: a read credential's outbound item is refused per item (`errors[].code
  FORBIDDEN`), produces no stored receipt, is not persisted, and inbound delivery still works.
- **Persistence parity** — the whole matrix runs under `node:sqlite` and `d1-double`
  (`D1Adapter` over the repository's existing simulated D1) with identical results.

### 7.2 Remaining findings on this slice

- **F8 (open, verified): credential operations escape the single authorizer.** `POST
  /api/v1/admin/tokens` gates with an inline `principal.role !== 'admin'` (`src/http/app.ts:329`),
  and `issueToken`/`rotateToken`/`revokeToken` are absent from `OP_SCOPES`. AC-06: an admin-role
  credential issued with `['read']` mints a fresh credential (201, expected 403). AC-14: the
  declaration table has no entry for any credential operation. Consequence: narrowing an admin
  credential does not reduce its administrative power — the exact property incident response needs.
  The same ad-hoc pattern appears in the rotate route (`app.ts:351-400`, inline role + subset rule)
  and housekeeping (`app.ts:~406`). This contradicts SPEC §3 (one authorizer) and the confirmed
  role-AND-scope contract, and it is reported as a real hole, not a stylistic nit.
- **F9 (open, same root): `requireAdmin` checks role only** (`src/core/authorize.ts:100-107`) and
  never consults the `admin` scope, so it cannot close F8 on its own; the lead has accepted this
  and is fixing both together.

### 7.3 Residual risks this evidence does not cover

- `processSingleMessage` is TypeScript-`private` but still enumerable on the prototype; it is
  reachable only through gated callers (`service.ts:158`, `service.ts:446`) and is explicit in the
  guard's allowlist. A future non-underscore helper would need the same treatment.
- The D1 profile here is the repository's D1-shaped double over in-memory SQLite, not workerd.
  No miniflare test exists at this revision, so "both storage profiles" means *both adapters*, not
  *both runtimes*.
- No real two-host exchange was performed; nothing here supports a delivery or wake claim, and no
  security claim is made about a live deployment.
- `dispatch` remains declared but unwired, as contracted; the guard fails if it is ever silently
  wired to an operation.

## 8. Re-verification at 166b7da (F8/F9 remediated)

Target: `feat/swb-lifecycle-001` @ `166b7daffe3d199ea9dae6f20ff32194a014decb`. Same read-only probe
method, same suite, unchanged assertions except where noted below.

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| `npx vitest run tests/review/lifecycle-scope-acceptance.test.ts` | **56 passed** (28 ACs × 2 profiles) |
| `npx vitest run` (whole repository) | **185 passed**, 27 files |

The lead's 129/129 reproduces exactly: 185 − 56 of mine = 129, with no failure anywhere.

- **F8 closed.** `POST /api/v1/admin/tokens` now calls `requireAdmin` **and** `requireOp` with
  `issueToken`; `OP_SCOPES` declares `issueToken`, `rotateToken`, `registerEndpoint` and
  `housekeeping` as `admin`. AC-06 green: an admin-role credential limited to `['read']` is refused
  (403). AC-25 records the consequence deliberately: such a credential still reads normally, but
  cannot issue, so the role survives while its administrative power does not. Any credential minted
  before this change without the `admin` scope must therefore be reissued; that is a deployment
  step, not a code defect, and it is stated here rather than discovered in production.
- **F9 closed.** `requireAdmin` now checks role **and** the `admin` scope.
- **AC-22 green:** self-service rotation narrows successfully and refuses escalation (403), and the
  narrowed credential really is read-only afterwards.
- **AC-23 green:** cross-endpoint rotation with the admin *role only* is refused (403); with role +
  scope it succeeds and the rotated credential works.
- **AC-24 green:** MCP `rotate_credential` is bound to the calling endpoint (`agent-obs` in the
  probe) and confers no write.
- **AC-26 green:** endpoint registration needs the admin authority, not merely an admin role.

### 8.1 Reviewer self-correction on AC-14

The first AC-14 draft demanded that `revokeToken` appear in `OP_SCOPES`. It does not, and it should
not at this revision: `src/auth/auth-service.ts:275` has **no route, no MCP tool and no caller in
`src/`** — revocation is performed internally by retirement after `requireAdmin` + `requireOp` have
already run. The assertion was over-reach, not a product gap, and it was corrected to name only the
four reachable credential operations. The guard now also fails if revocation ever becomes reachable
without a declaration, so the correction does not weaken it.

Corrected before reporting it as a finding, and recorded here rather than silently dropped.

## 9. Reserved declarations are acceptable, decoration is not (6f7ef9f)

Target: `feat/swb-lifecycle-001 @ 6f7ef9fe45f588fb31a0fec6ecce235aad6e6ecd`, which adds
`revokeToken: 'admin'` to `OP_SCOPES` as a reserved declaration with a limitation note.

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| Acceptance suite | **58 passed** (29 ACs × 2 profiles) |
| Whole repository | **187 passed**, 27 files (lead's 129 + my 58) |

The reserved entry is **accepted**, on condition it is not mistaken for a gate. A declaration with
no call site enforces nothing, and a table of decorative entries would quietly weaken the property
this review exists to protect. AC-27 therefore asserts that every declared operation has a
`requireOp(principal, '<op>')` call site in `src/`, with exactly two exemptions that must each be
real and are documented in the test:

- `sync` — composite: inbound gated by `hasScope(principal, 'read')`, each outbound section by
  `hasScope(principal, 'write')` (`src/core/service.ts:428,461,507,574`).
- `revokeToken` — reserved and unreachable: no route, no MCP tool, no caller in `src/`. AC-14 fails
  if it ever becomes reachable through an HTTP route without a declaration.

So: keep the entry, but it is now covered by a test that will complain if it becomes reachable, and
by one that would complain if any *other* declaration arrives without enforcement.

## 10. Final slice (ed43714) — reviewer sign-off

Final lead revision: `feat/swb-lifecycle-001 @ ed437144e37f3d17bd08cd86c1274305ea894d8e`, worktree
clean, pushed. The reserved `revokeToken` entry was dropped in favour of a contract note, so the
table once again contains only operations that are actually enforced.

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| Acceptance suite | **58 passed** (29 ACs × 2 profiles) |
| Whole repository | **187 passed**, 27 files (lead's 129 + my 58) |

AC-27 was made tolerant of the removal rather than pinning the previous draft: the composite `sync`
declaration must still exist, the reserved operation may legitimately be absent, and any *declared*
exemption must carry its reason. Nothing in the earlier judgement is weakened — a declared operation
still cannot arrive without enforcement, and revocation still cannot become reachable undeclared.

**Sign-off boundary for SWB-LIFECYCLE-001, stated so the receipt cannot overreach:**

Certified by this review: scope enforcement at the domain layer shared by HTTP and MCP;
`observer` read-only at issuance; suspension refused with a distinct `SUSPENDED` code; admin-only
reactivation (self-suspend allowed, self-reactivate refused); retired terminal and not
self-inflictable; presence updates unable to defeat lifecycle state; credential operations inside the
single authorizer; `401` / `403 SUSPENDED` / `403 FORBIDDEN` distinguishable; identical behaviour on
the `node:sqlite` and D1-shaped adapters.

Not certified, and not implied by anything above: workerd/D1 runtime behaviour (the D1 profile here
is a double over in-memory SQLite; no miniflare test exists at this revision); any real two-host
exchange, delivery or wake guarantee; any statement about a deployed or migrated board. Review was
read-only on the reviewer branch; nothing was merged.

## 11. Real-runtime verification and rollback audit (2026-12-04)

This section supersedes the workerd/D1 sentence in section 10. The release head
`afb3676111c1fedfb3764c4310084c30889104ce` was exercised against a real Workers runtime (`workerd`,
through `wrangler dev` / `unstable_dev`) and a real local D1 database, not only the D1-shaped double.

Evidence: `tests/review/lifecycle-real-worker.test.ts`, run as
`SWB_REAL_WORKER=1 npx vitest run tests/review/lifecycle-real-worker.test.ts` ->
`Test Files 1 passed (1)` / `Tests 1 passed (1)`, 26.8 s, Windows, node v24.19.0. The file is gated
behind that environment variable so it never races other wrangler-local tests.

Verified in the real runtime, in this order:

- applied `0001_initial_schema.sql` only; the live `sqlite_master.sql` for `endpoint_status`
  contains no `'suspended'`;
- started the Worker and requested `/health` (200); the live DDL still contains no `'suspended'`,
  because the Worker entrypoint never calls `initializeSchema`/`ensureSuspendedState`
  (`src/server/node-server.ts:28` is the only caller in `src/`);
- `POST /api/v1/admin/endpoints/:id/suspend` then returned
  `500 {"error":{"code":"INTERNAL_ERROR","message":"D1_ERROR: CHECK constraint failed: state IN ('available','busy','waiting','stale','offline','retired'): SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)"}}`;
- applied `0002_suspended_state.sql`; the live DDL then contains `'suspended'`, suspend returned
  200 and the state became `suspended`;
- the suspended endpoint's own bearer got `403` with code `SUSPENDED` on `GET /api/v1/inbox`;
- a credential whose endpoint has `role: admin` but scopes `['read','write']` got `403 FORBIDDEN`
  on `POST /api/v1/admin/tokens` - F9 holds in the real runtime, not only on the double;
- reactivation returned 200 and the same bearer then got 200 from `/api/v1/inbox`.

### F10 (open, release-relevant): no documented or automated Worker-path step applies the lifecycle migration

`wrangler.toml` declares `migrations_dir`, but `wrangler deploy` does not apply migrations, the
Worker never applies them, and the documented deployment recipe (`README.md` 155-166:
`d1 create` -> set the database id -> `wrangler deploy`) has no migration step. Consequence, proven
above: on an existing board, `suspend` and therefore `reactivate` fail with a 500 `INTERNAL_ERROR`
after this slice is deployed, while every test on the D1-shaped double passes. A release gate has to
carry an explicit operator step
(`npx wrangler d1 execute switchboard-db --remote --file=src/db/migrations/0002_suspended_state.sql`)
with or before the deploy, and the integration note (`docs/SWB-LIFECYCLE-001-integration.md`) should
say so; it currently does not mention migrations at all.

Two further properties of that step, read from the same files:

- `src/db/migrations/0002_suspended_state.sql` is not re-runnable: it creates `endpoint_status_new`
  unconditionally, so a second execution fails. Its TypeScript twin `ensureSuspendedState`
  (`src/db/schema.ts:187`) probes `sqlite_master` first and is idempotent. The `.sql` file and the
  code path do not share that property.
- `wrangler d1 migrations apply` is not a safe substitute on an existing board unless `0001` was
  applied through Wrangler's own migration records; the documented path applies schema by hand, so
  Wrangler would try to re-run `0001` (it is `CREATE TABLE IF NOT EXISTS` throughout, which limits
  the damage, but the tracking state is still wrong).

### F11 (open, process): there was no hosted CI, and the first hosted run fails on Linux for a pre-existing reason

The repository had no workflow files, no check runs and no Actions history for the release head, so
PR #6 and PR #7 carried empty status rollups. A review-only branch `ci/lifecycle-gate-verify`
(draft PR #8, base `feat/swb-lifecycle-001`, cut from the exact release head) adds
`.github/workflows/ci.yml`: `npm ci`, `npm run typecheck`, `npm test` on `ubuntu-latest` and
`windows-latest`, triggered by `pull_request` and `workflow_dispatch` only - deliberately no `push`
trigger. First run 47264724759:

- `verify (windows-latest)`: success;
- `verify (ubuntu-latest)`: failure, `npm test` exit 1, 186 passed / 1 skipped, with
  `tests/adversarial/chatgpt-oauth.test.ts` failing as
  `MiniflareCoreError [ERR_RUNTIME_FAILURE]: The Workers runtime failed to start` plus a workerd
  `internal error; reference = e7qdacuonf26q19iajfank4i`, retried twice. The same file passes on
  Windows, and `tests/adversarial/swb004-terrorbat.test.ts` (real `wrangler dev` Worker with a local
  D1 binding: `env.DB (switchboard-db) D1 Database local`, `Ready on http://127.0.0.1:34357`) passes
  on both operating systems.

That failure is a harness/platform defect in one test file at the release head, not a lifecycle-slice
regression: `chatgpt-oauth.test.ts` is untouched by this slice. It still means a required hosted gate
cannot be green on Linux as the tree stands, so it must be triaged or explicitly scoped out before CI
is treated as a release gate. Root cause was not established here; the reviewer had no Linux host.

### Rollback audit: older code against new data

Checked against `a9fb6d472682219b7ddffe9c600c244b68d655d8` (the parent head), not assumed:

| Surface | New data after the slice | Old code behaviour | Verdict |
| --- | --- | --- | --- |
| `endpoint_status.state` CHECK | widened to allow `'suspended'` | `SCHEMA_SQL` is `CREATE TABLE IF NOT EXISTS`, so the widened table is left alone | safe |
| rows with `state='suspended'` | present | `authenticate()` never reads `endpoint_status`, and `updateStatus` would overwrite presence | **authority restored silently** - a suspended identity authenticates again |
| `role='observer'` rows | present | `EndpointRoleSchema` lacks `'observer'`, but it is only used for request bodies; read paths return raw strings | safe; old code would refuse new observer registrations |
| credentials carrying `admin` scope | present after the required reissue | scopes are parsed as free strings and old code never requires `admin` | authentication safe; rollback also reopens F8/F9 (role-only admin) while it lasts |
| migration files | `0002` applied once | nothing re-runs it, and by hand it is not re-runnable | safe, not repeatable |

A rollback is therefore data-compatible but **not authority-compatible**: before rolling back, the
operator must either reactivate the suspended identities (accepting their return) or retire them
(terminal), and must accept that credential issuance reverts to role-only checks until the fix is
redeployed.

