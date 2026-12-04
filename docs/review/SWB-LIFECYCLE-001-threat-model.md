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
