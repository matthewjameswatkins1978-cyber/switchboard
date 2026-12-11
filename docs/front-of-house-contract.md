# Front of House — agent selection & intention-based dispatch (v1 draft)

Status: **DRAFT for review** (Ember, 2026-12-11). Issue: SWB-FRONT-001 (#27).
Companion contract: [`doctor-contract.md`](doctor-contract.md) (#26) — this
document **consumes** its fault catalogue, truth ladder (I8), and report
vocabulary; it does not fork them. Base: PR #29 branch
`swb/partner-baseline-20261211` @ `4d4bbdd` (which includes Lane A baseline
ledger and the Doctor contract draft).

Owner direction (#27): expose what an operator wants to accomplish, not the
plumbing. Callers state an *intention* and a *target name*; the front desk
resolves both deterministically onto the existing typed protocol. No second
routing framework, no embedded LLM, no GUI dependency, no polling.

## 1. Target resolution (selector)

Resolve **before** dispatch. Sources in order:

1. **Exact endpoint id** registered in the project — wins immediately.
2. **Verified local bindings** on this machine (endpoint, project, statePath,
   lock holder, heartbeat) — local truth, Doctor `local`/`ownership` stages.
3. **Server board** endpoint status for the project: state, `receiving`,
   `assignable`, last heartbeat, harness/role where published.

Output is a **handle** (never a guessed bare id):

```json
{
  "endpointId": "pi-switchboard",
  "projectId": "workshop",
  "harness": "pi",
  "state": "available",
  "receiving": true,
  "assignable": true,
  "freshnessMs": 12000,
  "capabilities": { "wake": true, "steerStop": true, "manualSyncOnly": false },
  "verifiedVia": ["exact-id", "board"]
}
```

Rules:

- Friendly-name match must be exact **and unique**. Ambiguous → refusal
  (`SWB.FRONT.AMBIGUOUS_RECIPIENT`) listing candidate handles; never guess.
- Typo suggestions (`SWB.FRONT.TYPO_SUGGESTION`, non-executing) are returned
  for the caller to re-resolve — a suggestion is never routed to.
- Stale board data (heartbeat beyond the caller's bound) → handle marked
  `stale`: routable for a stored message, never claimable as wake-capable.
- Wrong project → `SWB.FRONT.WRONG_PROJECT` refusal (Doctor authority stage
  corroborates via `SWB.AUTH.WRONG_PROJECT`).
- Targeted resolution only: asking for one agent never dumps the roster.

Capability claims are hints for choosing the intention path; the recipient's
Doorbell/policy verdict remains law (§3 receipts report the verdict, not the
claim):

| Capability | Source | Caveat |
| --- | --- | --- |
| `wake` | board `receiving && assignable` + freshness | recipient policy may still defer/deny (busy, paused, budget, lock) |
| `steerStop` | Pi-class driver `steer()` + doorbell enabled | cooperative safe-boundary steering; not an abort |
| `manualSyncOnly` | doorbell disabled/paused/passive adapter | receipt must carry the manual-sync instruction |

## 2. Intention mapping

Callers never choose message kinds. The desk maps intention → typed envelope:

| Intention | Envelope produced | Bound fields required | Activation behaviour |
| --- | --- | --- | --- |
| `message` | `chat/text.v1` (or caller-supplied existing kind) | recipient handle, stable message id | none — stored only; clients auto-ack as receipt (#13) |
| `assign` | `job/assignment.v1` | `jobId`, work-claim identity; attempt issued by work lifecycle | wakes iff recipient policy allows |
| `continue` | `job/continuation.v1` | `jobId`, `attemptId`, `evidenceDigest` (sha256), `replyToId` | wakes only a blocked job, exactly once; terminal job → refused receipt (below) |
| `stop-work` | `request_work_stop` work record; **plus** `job/stop.v1` message when the target is a Pi-doorbell endpoint | `workId` for the record path; endpoint handle for the steer path | steers the busy session at its next safe boundary; never an abort, never a service stop |

Hard rules:

- **Stop-work ≠ clock-out ≠ stop-service.** Three intentions, three
  envelopes, three receipts. The desk never conflates them, and an urgent
  ordinary chat message is never substituted for a typed stop.
- **Continuation of a terminal job is refused with its reason returned to
  the sender** (`job-terminal`). Live evidence 2026-12-11: seq358 was
  correctly denied `job-terminal` recipient-side, but the sender side got
  silence and Matthew had to relay by hand. The receipt (§3) closes that.
- Idempotency: stable message ids; a duplicate dispatch returns the
  original receipt stage and never wakes or steers twice.
- Authority is unchanged: sender allow-lists, role/scope gates, wake budgets
  and lock fencing all apply exactly as today. The desk adds no permission.

## 3. Dispatch receipt

One compact receipt per dispatch, using the Doctor contract's truth ladder
machine values (`configured → resolved → stored → received → wake_attempted
→ run_observed → acknowledged → outcome_known`), so a receipt `stage` is
directly comparable with `report.delivery.truth`; `eligible` and `refused`
are desk-local stages with no Doctor rung. A lower rung never implies a higher one — in
Doctor fault terms: `SWB.TRUTH.STORED_NOT_RECEIVED`,
`RECEIVED_NOT_WOKEN`, `WOKEN_NOT_OBSERVED`, `NO_ACK`.

```json
{
  "stage": "stored",
  "target": { "endpointId": "pi-switchboard", "projectId": "workshop" },
  "messageId": "…", "jobId": null, "attempt": null,
  "failureCode": null,
  "nextAction": "recipient is manual-sync-only; it will see this on its next sync",
  "doctorRef": "SWB.ACT.WAKE_DISABLED"
}
```

Failure codes: recipient-policy reasons are reused verbatim
(`sender-not-authorised`, `not-addressed-to-endpoint`, `job-terminal`,
`endpoint-locked-observer`, `wake-disabled`, `human-pause`, `session-busy`,
`assignment-active`, `rate-limit`, `allowance-exhausted`); desk-local codes
are namespaced `SWB.FRONT.*` (§1) and append-only. `doctorRef` links to a
Doctor fault code when a repair/diagnosis path exists. Unsupported
activation returns `stage: "stored"` plus the manual-sync instruction —
never a fabricated `run_observed`.

## 4. Surfaces

- **Agent tool**: one compact dispatch tool (`intention`, `target`,
  `content`/`jobId`/`workId` as the intention requires) beside the existing
  low-level `swb_send` — the low-level API stays fully supported.
- **Human/CLI**: minimal selector CLI where the host already has one
  (Pi extension command surface first); no GUI requirement.
- Bounded output: a resolution returns one handle (or an ambiguity list);
  a dispatch returns one receipt. No roster dumps, no polling.

## 5. First acceptance slice (maps to #27)

Isolated fixtures proving: exact-target selection; ambiguous-name refusal;
typo suggestion non-execution; stale-handle wake refusal (stored message
still routable); wrong-project refusal; manual-sync-only agent receipt;
wake-capable agent assignment; duplicate dispatch single wake; failed wake
refusal with reason; continue-terminal refusal receipt to sender; stop-work
steer to a busy fixture session (Pi driver, safe boundary) with
stop-work ≠ clock-out ≠ stop-service receipts kept distinct.

Live proof only under existing #19 guardrails and owner authority; no
deployment or new grants in this slice.

## 6. Non-goals

No orchestration platform, no embedded model/router, no new auth, no
blanket wake widening, no sender-side inference while idle. Friendly-name
resolution is exact-match only in v1 — fuzzy matching is a non-goal until
the exact path is proven.
