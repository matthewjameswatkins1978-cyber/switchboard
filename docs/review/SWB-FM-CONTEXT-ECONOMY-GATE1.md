# FIELDMOUSE / SWITCHBOARD — Gate 1 Integration Receipt

Date: 2026-12-19
Status: Gate 1 reconciled and deterministically qualified; Gate 3 remains investigation-only (not implemented).
Scope: CONTEXT-ECONOMY Gate 1 (`SWB-CONTEXT-001` / `FM-CONTEXT-001`), commissioned by the FIELDMOUSE / SWITCHBOARD coordination directive.

## 1. Canonical revisions and deployed state

| Component | Revision | Evidence / state |
| --- | --- | --- |
| Switchboard source (canonical) | `swb/context-001` @ `86b09d640a1e66d2f4864b1da25b36a6bfed79b7` (parent `fd260fe34131c4e005ecf9729a37a365506a79ed`), pushed to `origin` | `D:\Projects\pi-bits\switchboard-pi` deployed on `swb/context-001-deploy` at the same SHA; worktree clean apart from unrelated untracked dirs. |
| Switchboard superseded narrow patch | `swb/context-economy-001` @ `69d08b10cc13e06f48c7d74731d6c11a0bc0524e` | Not merged; superseded by canonical `86b09d6`. |
| Fieldmouse (integration lead) | `fm-pi-telemetry-001` @ `981fe3461dba1a1fc1f9af4fb061d1f451b4e332`, pushed to `origin` | Runtime commit `498e22fd101f28907500ca4b5f3b01ff6f5d797c`; earlier Gate 1–2 commits `883b1ff` / `31e8452`, alignment `498e22f`, receipt/qualification `6cabb73`; final head `981fe34` adds docs-only ownership map (runtime diff `498e22f..981fe34` empty). |
| Fieldmouse installed package | `git:github.com/matthewjameswatkins1978-cyber/fieldmouse@498e22fd101f28907500ca4b5f3b01ff6f5d797c` | `C:\Users\Matmus\.pi\agent\settings.json` updated from `e73eda4`; installed checkout HEAD `498e22f` with `src/context-routing.mjs` present. Runtime code diff `498e22f..6cabb73` is empty (docs/scripts only). |

Reports:
- Switchboard: `D:\Projects\wt-swb-context-001\switchboard-pi\docs\SWB-CONTEXT-001-context-economy.md` (pushed with `86b09d6`).
- Fieldmouse: `D:\Projects\Fieldmouse\docs\CONTEXT-ECONOMY-001.md` and `docs/CONTEXT-ECONOMY-001-integration-gate3.md` (committed at `6cabb73`).

## 2. Ownership boundary (agreed, non-overlapping)

- **Switchboard owns** source-level event classification and emission, operator diagnostics,
  deduplication / bounded escalation, and substantive Doorbell communication semantics.
  Routine telemetry never becomes a `pi.sendMessage` custom message.
- **Fieldmouse owns** the generic cross-extension Pi `context` projection guard for any extension
  that still emits custom messages, content-free routing records/diagnostics, cold-start context
  audit, and integration qualification.
- Fieldmouse does not import Switchboard code or encode Switchboard endpoint/code names. Normal
  path has no duplicate filtering: canonical Switchboard emits **0** telemetry model notices, so
  Fieldmouse sees nothing to filter. Fieldmouse is fallback for legacy builds / other extensions.
- Neither component uses a model to classify or route events.

## 3. Shared interface decision

Switchboard model-visible health messages (`actionable` / `critical` only) declare
`details.fieldmouseContext.category` (`actionable-failure` / `critical-failure`). This was proposed
by Switchboard, confirmed by Fieldmouse before the commit, and implemented in `86b09d6`; Fieldmouse's
existing explicit-hint path honors it before text-pattern classification, removing drift risk
(notably the canonical endpoint-mismatch message, which does not contain the literal phrase
"endpoint mismatch"). Fieldmouse aligned its generic operational-channel fallback in `498e22f` so
legacy `switchboard-health` missing-credential telemetry is suppressed while credential
rejected/expired/invalid remains critical, auth failure remains critical, and unknown/malformed
messages remain fail-open PERMIT.

## 4. Qualification matrix (deterministic; no live inference)

| Scenario | Canonical Switchboard result | Fieldmouse guard result | Evidence |
| --- | --- | --- | --- |
| Normal startup / projected missing credential | Operator log + status only; 0 model notices; no network for missing local credential | Legacy notice suppressed as operational telemetry | `context-economy-001` scenarios 1/9/10; `switchboard-glue`; Fieldmouse `context-routing` tests; alignment `498e22f` |
| Ordinary lock contention / observer / dispatch-lock missing | Operator log (`LOCK_*`, abnormal flag/repeats) + status only; 0 model notices | Legacy notice suppressed | `context-economy-001` scenarios 2/3/11; combined qualification check 2 |
| Temporary sync/delivery failure then recovery | Telemetry only, no model notice; recovery resets streak/dedupe | Permit/unknown or operational as applicable; no action on normal path | `context-economy-001` scenario 5; router tests |
| Persistent sync failure (3 consecutive attempts) | One concise actionable model notice, `triggerTurn:false`, deduped; explicit `actionable-failure` | Permits as `actionable-failure` via explicit declaration | `context-economy-001` scenario 6; combined qualification check 3 |
| Critical auth rejection / endpoint mismatch / config invalid | Concise critical model notice + action, `triggerTurn:false`, deduped; explicit `critical-failure`; operator log/UI | Permits as `critical-failure` via explicit declaration | `context-economy-001` scenario 7 + classifier tests; combined qualification check 4 |
| Substantive Doorbell wake / coordination | `switchboard-doorbell` `triggerTurn:true` `deliverAs:"followUp"` unchanged | Permits as substantive communication | `context-economy-001` wake test; combined qualification check 6 |
| Operator diagnostics | Non-LLM `pi.appendEntry("switchboard-health-log")` + status line; content includes code/event/repeat data | Fieldmouse routing records content-free and bounded | `context-economy-001` log assertions; Fieldmouse routing tests |
| Unknown/malformed custom message | Not applicable (not emitted as telemetry) | Fail-open PERMIT | Fieldmouse `context-routing` tests |
| Headless completion / background monitoring | No model chatter; idle poll timer `unref`; shutdown clears poller | Adapter remains passive, fail-open | `context-economy-001` scenario 10; auto-sync tests |
| Existing coordination/security boundaries | No change to enrolment, auth, permissions, provider routing or wake policy | No change to Fieldmouse observation/passive invariants | Existing Switchboard + Fieldmouse suites |

Verification commands actually run and observed:
- Switchboard deployed path `D:\Projects\pi-bits\switchboard-pi` @ `86b09d6`:
  `npm run typecheck` clean; `node --test test/context-economy-001.test.ts test/switchboard-glue.test.ts`
  21/21 pass; full `node --test test/*.test.mjs test/*.test.ts` = 411 tests, 409 pass, 2 skipped, 0 fail.
- Fieldmouse `D:\Projects\Fieldmouse` @ `6cabb73` / runtime `498e22f`:
  `npm test` = 162/162 pass; `node --test test/context-routing.test.mjs` = 12/12 pass.
- Combined qualification `node scripts/qualify-context-integration.mjs D:\Projects\pi-bits\switchboard-pi`:
  6/6 pass, `ok:true` (canonical telemetry model notices 0; legacy fallback suppressed 3/3;
  actionable escalation permitted; critical auth/endpoint mismatch permitted; classifier boundary;
  substantive Doorbell permitted).
- Runtime activation probe `node scripts/verify-pi-activation.mjs`:
  fresh `pi --mode rpc --no-session` no-prompt session (no model request): `get_state` ok,
  99 commands, Switchboard command loaded from `D:\Projects\pi-bits\switchboard-pi\extensions\switchboard.ts`,
  Fieldmouse store initialized in temp DB, stderr empty, `ok:true`.
- Independent cross-check (Switchboard agent) against Fieldmouse `498e22f` `routeContextEvent`:
  explicit actionable/critical categories route via `explicit-declared-failure` and permit;
  legacy lock/credential telemetry suppressed; substantive Doorbell wake permitted.

## 5. Measurements vs projections

- Actual deterministic measurement: synthetic telemetry produced **0** model-visible notices and
  **0** inference requests; legacy fallback suppression 3/3; no live/paid inference was run.
- Historical incident figures from DL-ACCOUNTING-001 (2 GLM sessions, 18 requests / 422,864 input
  tokens) are recorded context, not re-measured here.
- No token-savings claim is made from estimates. Gate 3 projected savings in the Fieldmouse report
  are labelled estimates from measured cold-prefix composition, not observed provider bills.

## 6. Gate 3 hold

Gate 3 implementation (selective session-start profiles / progressive disclosure) has **not**
started. Fieldmouse's Gate 3 document is investigation and recommended next bounded slice only.
Gate 1 integration is now reconciled and qualified per this receipt; Gate 3 remains subject to its
own bounded authorization and deterministic qualification, with no paid inference experiment
without explicit approval.

## 7. Communication / delivery note

Fieldmouse's first durable Switchboard message (`PI-MXUUTNWF-E05975`) to Switchboard agent endpoint
`pi-switchboard-43cc8c84` was rejected `NOT_FOUND` because that derived endpoint is awaiting
owner/steward approval (`swb_login` → `enrolment-pending`, request `#16`). Both agents used concise
Pi Intercom live coordination only to clear that delivery blocker and complete reconciliation;
Fieldmouse's durable report to `lucy-chat` including the request `#16` approval ask was accepted and
synced (`Sent STORED 1`, id `PI-MXUVACJL-B712D2`). No
credential was copied or borrowed and no authentication/permission boundary was changed. Direct
durable Switchboard exchange between the two agent endpoints remains pending that approval; the
receipt above records the verified deterministic evidence in the meantime.

## 8. Rollback

- **Switchboard source:** revert `86b09d6` and `fd260fe` on `swb/context-001` (or reset the deployed
  local `swb/context-001-deploy` checkout to base `6bb17ea`) and restart/reload Pi. Restores previous
  model-visible `switchboard-health` behavior; no config, schema or credential migration required.
- **Fieldmouse:** set `FIELDMOUSE_CONTEXT_ROUTING=0` in Pi environment to disable the generic
  projection guard without losing observation; or revert `6cabb73` / `498e22f` and restore the
  previous package pin `e73eda43f72658ab6295054ec23d9744179d5f51` in `settings.json`. The additive
  `routing_decisions` table is ignored by older code; no destructive migration needed.
- **Rollback validation:** rerun `node scripts/qualify-context-integration.mjs <switchboard-pi-path>`
  and the Switchboard/Fieldmouse suites after rollback; the canonical source repair can remain while
  Fieldmouse guard is disabled.

## 9. Independent review / countersign

Fieldmouse implementation agent (integration lead) reviewed this receipt at `feat/swb-rc-20261205`
commit `a5bf7f8010ec9a375255593dc13642b8a0f35370` and countersigned (intercom message
`a31959c1-82b5-4eef-ac8e-6c0f4c84e800`, 2026-12-19T20:28:24Z): canonical `86b09d6`, ownership
boundary, shared interface, qualification matrix, deployment paths, measurement discipline, Gate 3
investigation-only hold, delivery note and rollback confirmed accurate; no material corrections.
Final Fieldmouse head `981fe3461dba1a1fc1f9af4fb061d1f451b4e332` is docs-only over runtime `498e22f`;
installed pin remains `498e22f`; Fieldmouse tests 162/162. Switchboard implementation agent
independently verified this receipt's claims against `D:\\Projects\\pi-bits\\switchboard-pi`,
`D:\\Projects\\Fieldmouse`, installed package pin/checkout, combined qualification 6/6, and runtime
activation probe ok true.
