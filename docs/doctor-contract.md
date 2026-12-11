# Workshop Doctor — shared connection contract (v1 draft)

Status: **DRAFT for review** (Ember, 2026-12-11). Issue: WORKSHOP-DOCTOR-001 (#26).
This document is the *contract*. It deliberately contains no provider-specific logic and no
implementation; it fixes the shapes that Switchboard, the Pi host, and later adapters must agree on.

Existing material this contract **consumes and must not duplicate**:

| Source | What it already owns |
| --- | --- |
| `GET /api/v1/discovery` → `connection`, `capabilities`, `protocol`, `limits` | machine-readable connection descriptor (PR #25) |
| `runDoctor()` in `src/client/switchboard-client.ts` (PR #25) | the transport-side read-only check pipeline and `DoctorReport` |
| `GET /api/v1/auth/identity` | the only proof of identity for a bound credential |
| `src/doorbell/lock.ts`, `src/doorbell/policy.ts` (pi-bits) | endpoint ownership fencing and activation gating |
| `docs/secret-hatch-provider.md` | credential-broker contract; Doctor never becomes a second one |

## 1. Purpose

One doctor that answers, for a service/host or a connection id: *what is actually configured, what is
actually reachable, whose identity is being used, what authority is held, who owns the mailbox, and what
the last delivery really achieved* — then either reports, or applies a **known, reversible** repair inside
authority already granted.

Callable locally when Switchboard or MCP itself is broken. Two outputs from one run: human-readable and
machine-readable (`--json`).

## 2. Invariants

- **I1 No secrets.** No token, cookie, DSN, password or private key is ever printed, logged, put in a
  report, or included in evidence. Presence is reported as `present`/`absent`; a fingerprint may be
  reported as `sha256:<first 8>` of the *already-hashed* value.
- **I2 Read-only by default.** Diagnosis performs no mutation, sends no message, changes no presence,
  enrols nothing. Repair requires an explicit mode (`--repair` / `repair: true`).
- **I3 Local-first.** Local checks (config file, token presence, state file, lock file, process liveness,
  adapter install) run and are reported **before** any network probe, and must still produce a useful
  report when every network path is dead.
- **I4 No new auth store.** Identity is the existing bound credential (env/file) proved by
  `GET /api/v1/auth/identity`. Doctor never invents, copies, migrates or re-scopes a credential. Secret
  Hatch or the existing broker stays the credential authority.
- **I5 Repairs are bounded and reversible.** Only the repair families in §7. Each is idempotent, carries
  a verify step and a rollback note. Anything else is a refusal, not an attempt.
- **I6 No embedded model, no new poller.** Bounded probes: at most one retry per probe, a total probe
  budget declared in the report. No background loop.
- **I7 Consume, never duplicate.** Endpoint paths, protocol versions, capabilities and MCP transport come
  from the discovery descriptor. Doctor may *check* them; it must not hardcode a second copy of them.
- **I8 Truth ladder is explicit.** Configured → resolved → stored → received → wake attempted → run
  observed → acknowledged → outcome. A lower rung never implies a higher one.
- **I9 Refusal is a result.** Unknown or consequential faults return the smallest actionable blocker plus
  a next action. Silence or a guess is a defect.
- **I10 Deterministic.** Same inputs produce the same fault codes. Clock, pid liveness, and process table
  are injected, never read ambiently inside check logic.

## 3. Pipeline

`discover → diagnose → select → apply → verify → report`

Read-only runs stop after `diagnose`. `select` maps faults onto known repair ids; `apply` refuses unless
the repair's declared safety class is satisfied; `verify` re-runs only the checks that prove the repair
worked; `report` carries what changed and what remains uncertain.

## 4. Stages

Checks are grouped by stage so a reader can see *where* the chain broke. A stage that cannot run yields
`skip` with a reason, never `pass`.

| Stage | Question | Typical evidence |
| --- | --- | --- |
| `local` | what is configured on this disk? | config path, endpoint id, token presence, state/lock files, adapter presence |
| `reach` | is anything answering at the configured URL? | `GET /health`, TLS error class |
| `protocol` | does it speak a supported version? | `discovery.protocol.supported`, protocol header |
| `descriptor` | is machine-readable connection data available? | discovery `connection`, `capabilities`, `limits` |
| `identity` | whose credential is this? | `GET /api/v1/auth/identity` |
| `authority` | what may it do? | scopes/role, project match, endpoint match |
| `service` | is the service healthy for this identity? | `GET /api/v1/readiness` |
| `transport` | does the MCP/HTTP surface work? | MCP initialize + tool list, or documented SSE/HTTP paths |
| `ownership` | who owns dispatch/mailbox here? | lock record + pid liveness, duplicate-mailbox signals |
| `activation` | *may* a wake happen now? | wake capability, hold state, busy state, budgets |
| `truth` | what did delivery actually achieve? | server receipt, local receipt, ack, run observation |

## 5. Report shape (v1)

Backwards-compatible superset of today's `DoctorReport`: every existing field keeps its meaning; new
fields are additive.

```jsonc
{
  "reportVersion": 1,
  "doctorVersion": "1.0.0",
  "checkedAt": 0,
  "localOnly": false,
  "status": "ready",            // ready | public | degraded | unauthenticated | unreachable
  "target": {
    "kind": "switchboard",      // switchboard | lantern | credential-broker | host
    "service": "switchboard",
    "connectionId": "pi-switchboard",
    "baseUrl": "http://127.0.0.1:8787",
    "endpointId": "pi-switchboard",
    "projectId": "local",
    "transport": "mcp",
    "configPath": null,         // absolute path, no secrets
    "statePath": null
  },
  "identity": { "endpointId": "", "projectId": "", "role": "", "scopes": [], "expiresAt": null },
  "probeBudget": { "used": 4, "limit": 12, "retries": 0 },
  "checks": [
    { "stage": "local", "name": "config-endpoint", "status": "pass",
      "detail": "endpoint pi-switchboard from state file",
      "evidence": [{ "kind": "local-file", "ref": "state.json#endpointId", "observed": "pi-switchboard" }] }
  ],
  "faults": [
    { "code": "SWB.AUTH.REJECTED", "stage": "identity", "severity": "blocker",
      "title": "credential rejected by /api/v1/auth/identity",
      "evidence": [{ "kind": "http", "ref": "GET /api/v1/auth/identity", "observed": "HTTP 401" }],
      "safeRepair": { "id": "re-present-credential", "safety": "reversible",
                      "description": "re-read the credential already issued for this endpoint" },
      "verifyStep": "GET /api/v1/auth/identity returns 200 with the configured endpoint id",
      "rollback": "no configuration was written; abandon the repair and restart with the previous config",
      "nextAction": "re-present this endpoint's own credential; never copy another endpoint's" }
  ],
  "repairs": [
    { "id": "fix-config-endpoint", "applied": true,
      "changed": [{ "path": "state.json#endpointId", "before": "lucy", "after": "pi-switchboard" }],
      "verified": "pass", "verifyDetail": "identity endpoint equals configured endpoint",
      "rollback": "restore the previous value recorded above" }
  ],
  "delivery": { "truth": "stored", "messageId": "…", "acknowledgedAt": null, "runObserved": false },
  "nextActions": ["…"],
  "notes": []
}
```

Rules:

- `status` keeps exactly the five existing values. A run that repaired something still reports the
  post-repair status; the `repairs[]` array is the record of what changed. (Open question Q2.)
- `faults[].code` is the stable machine handle; `title`/`detail` may be reworded freely.
- `evidence[].ref` names a *locator*, never a value: `state.json#endpointId`, `GET /health`, `lock.json`.
- Nothing in the report may contain a credential, a full message body, or a filesystem path outside the
  configured workshop roots.

## 6. Fault codes (v1)

Namespaced, append-only. Consumers must treat an unknown code as `warning` with its own text.

| Code | Stage | Meaning |
| --- | --- | --- |
| `SWB.LOCAL.CONFIG_MISSING` | local | no usable config where one is expected |
| `SWB.LOCAL.CONFIG_UNREADABLE` | local | config exists but is malformed/unparseable |
| `SWB.LOCAL.NO_CREDENTIAL` | local | no credential present anywhere local |
| `SWB.LOCAL.ENDPOINT_MISMATCH` | local | configured endpoint id disagrees with the credential's |
| `SWB.LOCAL.ADAPTER_MISSING` | local | required harness/adapter not installed |
| `SWB.REACH.UNREACHABLE` | reach | connection refused/timeout at the configured URL |
| `SWB.REACH.TLS` | reach | TLS/certificate failure (distinct from unreachable) |
| `SWB.PROTO.INCOMPATIBLE` | protocol | server does not offer a supported protocol version |
| `SWB.PROTO.DESCRIPTOR_MISSING` | descriptor | discovery lacks `connection`/`capabilities` |
| `SWB.AUTH.REJECTED` | identity | credential refused (401/403) |
| `SWB.AUTH.EXPIRED` | identity | credential expired (distinct from rejected) |
| `SWB.AUTH.REVOKED` | identity | credential/enrolment revoked — terminal, no repair |
| `SWB.AUTH.SCOPE_MISSING` | authority | identity valid but lacks the needed scope/role |
| `SWB.AUTH.WRONG_PROJECT` | authority | identity belongs to another project |
| `SWB.SERVICE.UNREADY` | service | authenticated readiness failing server-side |
| `SWB.TRANSPORT.MCP_FAILED` | transport | MCP initialize/tools-list fails where MCP is expected |
| `SWB.OWN.LOCK_HELD` | ownership | another live process owns dispatch — observer only |
| `SWB.OWN.LOCK_STALE` | ownership | lock file exists but its holder is provably dead |
| `SWB.OWN.DUPLICATE_MAILBOX` | ownership | two processes believe they own the same mailbox |
| `SWB.ACT.WAKE_DISABLED` | activation | wake capability off: stored only, manual sync expected |
| `SWB.ACT.DEFERRED_BUSY` | activation | agent busy; eligible but not now |
| `SWB.ACT.DEFERRED_PAUSED` | activation | hold/abort/recovery pause in force |
| `SWB.ACT.BUDGET_EXHAUSTED` | activation | wake budget/rate exhausted |
| `SWB.TRUTH.STORED_NOT_RECEIVED` | truth | server stored it; no client receipt yet |
| `SWB.TRUTH.RECEIVED_NOT_WOKEN` | truth | client persisted it; no wake attempted |
| `SWB.TRUTH.WOKEN_NOT_OBSERVED` | truth | wake attempted; no run observed |
| `SWB.TRUTH.NO_ACK` | truth | run finished but no acknowledgement recorded |

`SWB.TRUTH.*` codes are the machine form of invariant I8 and are the reason the doctor can say
"this message is stored" without implying it was received, woken, or answered.

## 7. Repair families and safety classes

| Repair id | Class | Preconditions | Verify | Rollback |
| --- | --- | --- | --- | --- |
| `re-present-credential` | reversible | the credential is already issued to *this* endpoint; no new enrolment | `auth/identity` 200 and endpoint matches | nothing written |
| `fix-config-endpoint` | reversible | credential proves a different existing endpoint id | identity match check passes | restore recorded previous value |
| `clear-dead-lock` | reversible | lock holder pid is provably dead (injected `isPidAlive`) and heartbeat stale | lock acquire succeeds or a fresh lock is observed | no-op if another holder appears; lock file content preserved in `changed` |
| `restart-owned-poller` | reversible | the poller is ours, idle, and no assignment is in flight | health/presence readback, no duplicate mailbox | stop the restarted process; state files untouched |
| `install-adapter` | requires-owner | adapter is a documented, already-supported one | capability probe after install | uninstall path recorded |
| — | refused | `AUTH.REVOKED`, `AUTH.WRONG_PROJECT`, `AUTH.SCOPE_MISSING`, `OWN.LOCK_HELD`, any unknown fault | — | — |

Refusals must name *which* precondition failed. `AUTH.SCOPE_MISSING` is deliberately not repairable by
Doctor: widening authority is an owner decision, not a repair.

## 8. Adapter contract (`doctor-adapter.v1`)

```ts
export interface DoctorTarget {
  id: string;                                  // stable connection handle
  kind: 'switchboard' | 'lantern' | 'credential-broker' | 'host';
  entry?: { baseUrl?: string; transport?: 'mcp' | 'http'; command?: string };
  local?: { configPath?: string; statePath?: string; lockPath?: string };
}

export interface DoctorAdapter {
  readonly id: string;                          // e.g. 'switchboard'
  readonly version: string;                     // adapter semver, independent of report v1
  readonly kinds: DoctorTarget['kind'][];
  /** What this adapter can do; the runner must not ask for more. */
  capabilities(): {
    stages: Stage[];
    repairs: RepairId[];
    mutates: boolean;                           // must be false for diagnosis
    needsNetwork: boolean;
  };
  /** Read-only. Returns checks only; must never mutate. */
  probe(target: DoctorTarget, ctx: DoctorContext): Promise<DoctorCheck[]>;
  /** Repair specs, referenced by fault codes; applied only by the runner. */
  repairs(): RepairSpec[];
}

export interface DoctorContext {
  nowMs: number;
  fetchFn?: typeof fetch;
  isPidAlive?: (pid: number) => boolean;
  readFile?: (path: string) => Promise<string | null>;   // injected: fixtures, tests
  budget: { remaining: number };
  mode: 'diagnose' | 'repair';
}
```

Rules: adapters are pure given `DoctorContext`; no adapter owns a clock, a process table, or a network
stack of its own; an adapter that cannot express a check returns a `SWB.PROTO.DESCRIPTOR_MISSING`-style
skip with a reason rather than guessing.

Second adapter (required before this is "workshop-wide"): **Lantern Keeper** — MCP reachability,
`tools/list` presence, and project/scope binding against the *already configured* endpoint. Read-only in
slice 1; its only repair is `re-present-credential`. Credential-broker adapter: reports presence and
expiry of a *referenced* credential and never returns the secret.

## 9. Implementation homes

| Piece | Home | Why |
| --- | --- | --- |
| this contract (enums, shapes, version) | `switchboard/docs/doctor-contract.md` | one shared, reviewable surface |
| Switchboard service adapter (transport truth) | `switchboard` `src/client/switchboard-client.ts` (`runDoctor`) extended with `stage`/`faults` | server-authoritative facts stay with the server code |
| local checks, ownership checks, repairs, CLI, MCP wrapper | `pi-bits` `switchboard-pi/src/doctor/` beside `doorbell/` | must work when Switchboard/MCP are broken |
| delivery-truth vocabulary | shared with `doorbell/policy.ts` decisions | one activation vocabulary, not two |

`sb doctor` (CLI) and an optional read-only MCP tool wrap the same runner. Repair is only reachable via an
explicit flag; no tool call may apply a repair implicitly.

## 10. Module skeleton (pi-bits, first slice)

```
src/doctor/
  report.ts            types from §5, redaction helpers, report assembly
  stages.ts            ordered pipeline, stage skip semantics, probe budget
  context.ts           DoctorContext construction (injectable clock/pid/file/fetch)
  checks/local.ts      config, credential presence, state/lock files, adapter presence
  checks/network.ts    health, discovery, identity, readiness (delegates to SwitchboardClient.runDoctor)
  checks/transport.ts  MCP initialize + tools/list (read-only)
  checks/ownership.ts  lock record + pid liveness + duplicate mailbox signals
  checks/truth.ts      receipt/ack/run-observation ladder
  repairs/re-present.ts, repairs/config-endpoint.ts, repairs/dead-lock.ts, repairs/poller.ts
  adapters/switchboard.ts, adapters/lantern.ts, adapters/credential-broker.ts
  cli.ts               `sb doctor [--json] [--repair] [--connection <id>]`
  schema.json          JSON Schema for report v1 (machine consumers, CI validation)
test/doctor/*.test.mjs node --test, fixtures only, no live network
e2e/doctor-fixtures/   synthetic config/state/lock files per scenario
```

Determinism: every check takes `DoctorContext`; no `Date.now()`, `process.kill`, or `fetch` inside checks.

## 11. First acceptance slice (maps to #26)

Reproduce, in isolated fixtures: wrong endpoint, bad credential, missing scope, local config drift,
conflicting mailbox ownership, and healthy service with failed wake. Prove:

1. correct diagnosis for all six (stable fault codes, no secrets in output);
2. two safe repairs end to end — `fix-config-endpoint` and `clear-dead-lock` — each with verify and
   rollback evidence;
3. refusal with the exact failed precondition for `OWN.LOCK_HELD` and `AUTH.SCOPE_MISSING`;
4. a second adapter (Lantern Keeper) proving the contract is provider-neutral;
5. one bounded real check against a locally bootstrapped service (existing `e2e/server-bootstrap.mjs`),
   no deployment, no new grants (#19 guardrails).

## 12. Non-goals

Not a monitoring service, not a poller, not an orchestration layer, not a credential store, not a model
call, not a replacement for `runDoctor`'s transport view or for Secret Hatch. Not a universal framework in
slice 1.

## 13. Versioning

`reportVersion` is bumped only for breaking shape changes. Fault codes are append-only. Adapters declare
their own version and may be updated independently. A consumer that meets an unknown `stage` or `code`
must degrade to `warning` with the supplied text, never crash or silently drop it.

## 14. Open questions (for Ember)

- **Q1** Does any repair need a Tethers/policy decision, or is the existing owner guard the whole
  authority story? (Contract currently assumes existing authority only.)
- **Q2** Should `status` gain `repaired`, or is post-repair `status` + `repairs[]` enough? (Current draft:
  no new status value.)
- **Q3** Does the CLI live in `sb` (switchboard repo) or only in pi-bits? Draft: pi-bits owns the runner,
  switchboard keeps `sb doctor` as the transport-only view it already has.
- **Q4** May the doctor read another harness's state directory read-only (e.g. Codex home) to detect
  duplicate mailbox ownership, or is that out of bounds for slice 1?
