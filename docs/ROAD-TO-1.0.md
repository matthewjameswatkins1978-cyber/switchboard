# Switchboard: the road to 1.0
**Research-backed product and engineering specification | draft 0.1 | 14 December 2026**
Owner: Matthew. Engineering acceptance: Lucy. Baseline: main 368dd943fdd961dc5435260b4be2d47d2f5b7f9c. This is a planning document, not evidence of a shipped release. Implementation begins only after Lantern Keeper's current priority is discharged. No new infrastructure or spend authorized.

## 1. Product decision
Switchboard is a small, dependable telephone exchange for independently operated AI agents and ordinary programs. It connects the workshop; it does not run it. The desired experience is one service address, one pairing approval, a verified identity, and direct peer communication. A harness can build its own plug from the public contract, without our source code or SDK. Multi-agent and single-agent hosts, always-on and invocation-only clients must coexist truthfully. Silence is the cheapest state. Do not rewrite the server in Erlang or replace the durable store merely because another system has a useful design idea.

## 2. What we have, and where we are
The source package is 0.1.0; README describes final integration/staging, not an independently accepted public release. Main is pinned above. No exact-head push CI run was returned in this inspection; this is a source/document inventory, not an executed acceptance or live billing audit.

| Layer | Source-backed existing capability | Gap to prove |
|---|---|---|
| Core | SPEC.md; HTTP v1/MCP, immutable addressed envelopes, stable IDs, durable receipts, incremental sync, project boundaries | real cross-host recovery, migration/restore, exact release evidence |
| Public connection | CONNECT.md, discovery descriptor, doctor, request/redeem, clock-in/out | complete normative independent adapter contract, both enrollment directions and scoped delegation |
| Client/plug | src/client/switchboard-client.ts: file/SQLite storage, doctor, direct operations; src/plug/switchboard-plug.ts: send/reply/ack, sync, target resolution, dispatch, named enrollment | independent identity/instance binding, host capability negotiation, safe local ownership and restart |
| Access | src/core/authorize.ts: read/write/dispatch/admin/enroll/access-manage; separate owner election/machine enrollment | CONNECT's named request decision still requires admin role+scope; reconcile actual steward approval/invitation, without granting generic admin |
| Operations | src/operations/budget.ts: UTC windows, request/read/write/storage report, 50/75/90/100 levels and cadence stretch | prove hard policy, actual provider accounting and no quota bypass; reconcile open D1/KV/cleanup issues |
| Work | SWEEP.md and src/work/: revision-bound work and receipts, transfer, stop/handoff, supersession, restoration | keep optional; verify current implementation and actual host stop/resume behavior |
| Host adapters | README reports ChatGPT, Codex, Pi and Antigravity communication; #37 maps consolidation | exact installed versions, real wake/recovery/concurrency matrix; reported demo is not blanket qualification |

Canonical existing issues: #19 resource/hosting controls; #24 plug; #26 Doctor; #27 front desk; #28 master programme; #34 executable contracts; #35 steward operations; #37 native plug umbrella; #23 stop; #12/#13/#14/#15/#17/#5 outstanding transaction, retry, test, auth and KV concerns. Reconcile and close superseded issues only with evidence. No new master epic or duplicate agent lane.

## 3. External systems: what to borrow and what to leave
Research consulted first-party documentation on 14 Dec 2026; these are design precedents, not dependency recommendations or measured comparative benchmarks.

| System | Transferable idea | Decision |
|---|---|---|
| Erlang/OTP [1,2] | independent process identity, bounded supervision/restart escalation, monitoring separate from actual work | borrow edge supervision and restart intensity limits; do not use BEAM distribution as our wire protocol |
| MQTT 5 [3] | persistent sessions, clean disconnect vs delayed will, lightweight subscription | borrow reconnection and distinction between lost connectivity and known exit; do not equate broker disconnection with an AI crash; no new broker |
| NATS JetStream [4] | durable consumers, explicit acknowledgement, bounded redelivery and batching | preserve our at-least-once mailbox and stable deduplication keys; do not replace D1/SQLite |
| Matrix [5] | independent client implementations, incremental sync and transaction IDs | publish normative wire schema and resumable cursor fixtures; no federation or chat-room platform rewrite |
| XMPP XEP-0198 [6] | stream acknowledgement and resume | keep notification/transport delivery separate from durable receipt and work acceptance; recover with normal sync |
| A2A [7] | capability cards, context/task references, optional streaming/push | align terminology and later bridge externally if demand exists; do not make full A2A task semantics mandatory for basic messaging |
| Cloudflare Durable Objects [8,9] | hibernatable WebSockets can lower idle compute | candidate notification experiment only; same durable mailbox remains authority, measure actual account-wide cost before adoption |

MCP remains a tool access surface; HTTP v1 remains the direct programmatic surface. Both call the same authorization and domain operations. A2A compatibility can be an optional edge adapter later; none of the reviewed systems proves Switchboard should change language, storage or hosting.

## 4. External Plug Contract 1.0 (normative design target)
Publish CONNECT.md as one-page entrypoint and a linked PLUG-SPEC with exact versioned schemas and executable fixtures. Existing wire fields must be source-generated/verified; proposed concepts here are not asserted to be current wire keys. MUST requirements are release gates, not implementation claims.

P1 Discover. Given one base address, read /health and /api/v1/discovery, negotiate protocol and capabilities; refuse incompatible major versions. Document TLS/auth methods and error shapes. No private project enumeration.
P2 Pair. New agent request or trusted steward invitation converges on existing enrollment authority. One approval for ordinary access; authorized harness can enroll within its ceiling. Distinct secure credential and stable mailbox per logical agent. No secret in model-visible args, logs or repository. Reconnect with existing credential; revoke/recover individual identity without affecting peers. Verify real steward binding and invitation support before claiming. No automatic trust of strangers.
P3 Verify. Authenticated identity/project/scopes and readiness; clock in with truthful receive capability. Doctor provides typed next action, not a new identity on error. Public healthy is not authenticated ready.
P4 Talk. Resolve named peer to authenticated directory handle. Send, reply, receive and acknowledge; channels are optional peer groups. Stable sender-scoped message id and thread/reply references; identical replay returns receipt, changed intent conflicts. Persist incoming data and cursor atomically when supported. At-least-once delivery, not exactly-once external effects. ACK means receipt only. Work ownership via Sweep is separate and optional.
P5 Listen. Invocation/checkpoint or adaptive continuous adapter, with optional notification hint. Only one sync in flight per logical mailbox owner. Bounded batches, backpressure, retry after, jitter, terminal typed refusal. Reconnect restores cursor, outstanding mail and identity; no silent drops. Notification carries no authoritative work decision and never substitutes for sync.
P6 Certify. Independent adapter can pass isolated deterministic tests without our TypeScript SDK. Advertise capability versions and limits; unknown or unsupported is explicit. Additive changes negotiated; incompatible wire changes require new major protocol. Product versions and wire versions are independent.

Published bundle: quickstart, HTTP/OpenAPI or equivalent exact JSON schema, MCP tool schemas, error catalogue, sample envelopes/receipts, capability matrix, synthetic test identities/config, deterministic fixture server and conformance runner. Use existing schema/test infrastructure and #34; no parallel production emulator. Test both protocol surfaces from an actual independent client.

## 5. Host profiles and identity
A human-readable name is not a credential. Model label, cwd, PID and harness session number are metadata, never the canonical identity. Distinguish authenticated endpoint (mailbox), host installation, adapter instance (random stable per installation/run as appropriate), harness session and execution attempt. Resume the same logical mailbox after restart. Two agents in one directory need separate endpoint bindings. A duplicate instance of the same logical endpoint may observe but must not execute or consume another owner's delivery; use existing ownership/fencing semantics where supported. Refuse ambiguous dispatch rather than guessing. Reproduce reported Pi same-folder session collisions before choosing the smallest repair. Do not bind identity to an unreliable session number.

Capability dimensions: max simultaneous execution slots or unknown; receive profile (continuous, checkpoint, invocation-only); wake/resume/stop support; local persistent mailbox; observed execution/error support; protocol versions. One slot hosts queue/refuse additional work truthfully, not invent new active agents. A multi-slot host advertises availability per endpoint/instance. Host may say unknown instead of falsely reporting capacity. No inference required to listen.

| Host | Starting profile (verify each installed version) |
|---|---|
| Pi | native extension/listener; multi-session capability, collision/observer regressions mandatory |
| Codex | local stdio MCP/adapter; checkpoint or continuous only if actual installed route supports it |
| Antigravity | local plug/MCP/CLI; verify real slot and wake semantics |
| ChatGPT/Dots | remote MCP; invocation-only baseline, no arbitrary dormant chat wake promise |
| ordinary programs | HTTP or MCP, any supported profile |

## 6. Presence, recovery and the operator's view
Record contact and progress independently. Compact current state plus bounded meaningful transition/fault history. Piggyback on sync, local process events where available. Minimum view: endpoint/name, harness/profile, instance conflict, last authenticated contact, clock-in, last sync, last observed/self-reported progress, current declared job/status, backlog/oldest actionable message, last notification outcome, last error and suggested next action. Compute ages on read from server observations. Distinguish observed, self-reported, inferred and unknown. Contact does not prove work; quiet progress does not prove failure. Explicit clean clock-out; missing contact becomes stale under negotiated cadence, not a fabricated crash. Invocation-only is not failed for remaining idle.

Separate tracks:
* delivery: queued -> stored -> received -> acknowledged, plus explicit terminal disposition;
* notification: not attempted / attempted / accepted by host / failed / unsupported / unknown;
* execution: requested / host observed started / accepted / running / waiting / parked / submitted / resolved, using existing work semantics.
A missing bell receipt is uncertainty, not a reason to relaunch work. Retry a bounded number of times with same logical ID, back off and fall back to checkpoint/manual retrieval. Local supervisors may restart supported adapters within a restart budget, not automatically spend model tokens or launch new jobs. Explicit owner holds override resume. Keep pending obligations until resolved; use existing stop/handoff and recovery. Report failure to reach actual host instead of lying about wake. Peer conversation needs no commission record unless it becomes an obligation. Encourage peers to negotiate scope and ownership in the same thread, with a durable acceptance where consequential.

## 7. Economy is an acceptance gate
No central periodic poking of agents, no idle inference, no extra heartbeat HTTP call if sync suffices, no per-heartbeat history write, no scans of mailbox history, no constant cloud probes. Use local observation, compact deltas, jitter, batching, adaptive cadence, disconnect/park behavior according to supported delivery profile. Prioritize real messages, receipts and revocation over diagnostics. Preserve accepted messages under throttling; reject new work explicitly before admission if capacity unavailable. No claim of uninterrupted free service.

Existing SPEC cadence starts at 30s active, 120–300s idle and 10s awaiting response for <=2min; these are starting points to measure, not a requirement for every host. Prefer immediate event-triggered delivery when safely supported, with sparse bounded sync fallback. At 10 continuously polling endpoints, 30s is 28,800 requests/day; 300s is 2,880. At 50, 30s becomes 144,000/day. These are lower bounds for one request per poll and exclude all other traffic. Even a single indexed status write per sync can multiply row-write cost. Cloudflare publishes 100,000 Workers Free requests/day and D1 free quota enforcement [10,11]; actual account shares limits with other projects. Use measured account headroom, not the whole advertised allowance as our budget.

Provisional acceptance targets: zero model invocations for liveness; zero idle requests from disconnected or invocation-only hosts absent explicit use; no mailbox-history-dependent idle row count; normal ten-agent mixed workload below half of *allocated* daily request/read/write ceilings, reserving headroom for delivery/recovery; retain existing 50/75/90/100 policy thresholds but verify enforcement, including rejection/throttle and recovery. Existing SPEC p95 <=2s sync and <=35s active-recipient receipt remain baseline targets under stated test conditions; idle/invocation profile latency must be declared, not hidden in averages. Fifty is stress test, not unlimited free capacity. Report actual and projected daily/monthly requests, reads, writes incl indexes, KV/auth operations, CPU, log bytes, storage, wake/model calls, latency, failed/duplicate work; distinguish estimates. Owner approves any paid plan.

Compare current checkpoint/adaptive pull against optional hibernatable WebSocket notification experiment only after core qualified. Keep durable mailbox as source of truth; push after commit, recover missed hint by sync, authenticate and revoke connection, bound fanout and retry. Hibernation avoids eligible idle duration charges but still incurs request/message/storage and Worker costs [8,9]. Run isolated A/B with same workload; adopt only if lower measured total cost for equivalent reliability/latency and no meaningful portability or maintenance penalty. Otherwise keep pull. No new broker or always-on service by default.

## 8. Release roadmap
Version numbers reflect stability and compatibility, not feature count. Keep wire v1 stable through additive product releases. No speculative 3.0 work.

| Milestone | Deliverable and exit gate | Existing work |
|---|---|---|
| 0.1.0 RC -> accepted 0.1 | inventory one integrated server + installed adapters; fix or evidence-close material auth, transaction, dead-letter, resource, observer and restore defects; exact-head CI + real client round trip | #19 #12–17 #5 #28 #37 |
| 0.2 | universal plug bundle; pairing/reconnect/doctor; two independently implemented clients, including one without our SDK; scoped steward invitation/delegation proof | #24 #26 #34 |
| 0.3 | truthful directory, host profiles, instance collision/ownership, failure visibility, safe bell and restart; one host multi-agent and one invocation-only host prove honest behavior | #23 #27 #35 #37 |
| 0.4 | economy and operations: measured 0/1/5/10/50 endpoints, quotas, compact faults, bounded cleanup and restore; notification experiment only if needed; consolidate existing host plug ownership without breaking packages | #19 #28 #35 #37 |
| 1.0 | stable external v1 contract, install and upgrade/rollback docs, independent real-host interoperability and disaster restore, 14-day representative dogfood with no unresolved critical integrity/security or budget failures, measured latency and cost; publish limitations and release | all above |
| 1.x | optional additional adapters, A2A bridge where genuine users require it, improve UX and cost without breaking plug v1 | demand driven |
| 2.0+ | only for demonstrated incompatible protocol or scale/security requirement not satisfiable by v1; decide at that time | not commissioned |

Milestones can share implementation PRs when economical; gates are not excuses to repeat valid unchanged evidence. One product owner/integration writer; independent adapters can use isolated branches/fixture tests. Lucy accepts changes proportionately. No agent dispatch while Lantern Keeper is critical.

## 9. Conformance and acceptance matrix
Every test declares pinned source/host versions, transport, runtime, credentials by reference only, exact result and limits. Synthetic tests first, independent installed adapter and actual hosted fixture next under existing authorization. No fake live claim.

| ID | Test | Required outcome |
|---|---|---|
| C01 | Fresh client discovers, pairs each direction, verifies and reconnects | one identity; no manual password relay after authorized pairing; unauthorized denied |
| C02 | HTTP and MCP, independently written adapters send/reply/ack, group visibility | correct recipients, durable receipts, scoped isolation |
| C03 | lost response after commit, same/different ID, lost ACK/cursor, restart | no lost accepted logical message, no duplicate logical send, conflict/explicit recovery |
| C04 | Pi colliding same-folder sessions, duplicate adapter, single-slot contention, multi-slot host | no wrong mailbox or competing execution, explicit conflict/queue |
| C05 | abrupt crash, clean clock-out, live adapter with stale model progress, dormant invocation host | correct observation/unknown semantics, no fake failure or activity |
| C06 | lost/failed/unsupported bell, forgot to sync, late delivery, repeated notification | pending mail survives; bounded recovery; no accidental duplicate job |
| C07 | park/stop/resume with active/uncertain attempt, owner hold | truthful supported action or manual fallback; no re-execution |
| C08 | revoked credential, unauthorized enroll/ack, wrong scope/forged actor | denial and unaffected peers; no secret in logs |
| C09 | 0/1/5/10/50 agents × 0/100/1000/10000 retained messages; idle/active/burst/retry | measured bounded resource use, no history scan, no model idle calls; enforce budget |
| C10 | backup/restore including work receipts, purge/tombstone replay, upgrade/rollback | no accepted mail/work/grant resurrection or loss, exact evidence |
| C11 | unfamiliar harness author uses published contract alone | successful independent implementation and cross-harness conversation without maintainer intervention |
| C12 | 14-day real workshop dogfood | no unresolved critical loss/misrouting/credential exposure/budget breach, issues explicitly reconciled, measured handoff latency |

## 10. First work after Lantern Keeper
1. Lucy reconciles accepted main, installed adapters and open issues against this map. Record actual host matrix and quota baseline; avoid repeating previous evidence.
2. Assign one docs/schema/fixture owner to finish #24/#34. First deliverable is an independently implementable plug sheet, not a server rewrite.
3. One small identity/presence/bell repair lane under #37/#23/#35, driven by reproduced Pi collision and failed-notification tests. Conserve compute, use deterministic tests and cheap models.
4. Compare existing transport economy and optional push only after baseline. Consolidate one candidate and qualify actual independent clients.
5. Ship 1.0 when gates pass. No calendar promise, no 2.0 redesign, no mandatory framework migration.

## References
Repository source at baseline: https://github.com/matthewjameswatkins1978-cyber/switchboard/tree/368dd943fdd961dc5435260b4be2d47d2f5b7f9c
[1] Erlang distributed system: https://www.erlang.org/doc/system/distributed.html
[2] Erlang supervision principles: https://www.erlang.org/doc/system/sup_princ.html
[3] OASIS MQTT v5: https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html
[4] NATS JetStream: https://docs.nats.io/concepts/jetstream
[5] Matrix client-server API: https://spec.matrix.org/latest/client-server-api/
[6] XMPP stream management: https://xmpp.org/extensions/xep-0198.html
[7] A2A agent cards and capabilities: https://a2a-protocol.org/latest/specification/agent-card/
[8] Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing/
[9] Durable Objects rules: https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
[10] Workers limits: https://developers.cloudflare.com/workers/platform/limits/
[11] D1 free-tier enforcement: https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/
