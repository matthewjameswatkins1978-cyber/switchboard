# SWB-VERIFY-001 — can we verify a design before we implement it?

**Verdict, first, because the report is worth less than the answer.**

Yes, but not in the way the mission brief expected. A hand-written transition relation plus
an exhaustive bounded explorer cost about an hour, ran in two seconds, and produced three
counterexamples — including one that **falsified the repair the programme was about to
adopt**. Quint added a second, independently typed encoding and a symbolic check, and found
nothing extra; it is worth keeping as an escalation, not as a routine.

The finding that matters:

> A server-arbitrated lease with a fencing epoch orders **commits**. It does not order
> **effects**. Two sessions can each hold a legitimate lease for the same logical message in
> turn, and both can write to the external world. Duplicate execution is prevented by an
> idempotency key at the effect boundary, not by the lease.

That defect was reachable in the *corrected* model — the design this programme had already
started building — at depth 7:

```
store(m0) → sync(A,m0) → claim(A,m0) → execute(A,m0) → sync(B,m0) → claim(B,m0) → execute(B,m0)
```

Nothing in this directory changes production code. No deployments, no live credentials, no
merges, no new services; every model is fictional.

---

## 1. What is being verified

Switchboard is a durable cross-host messaging system. The incident that motivated this
mission: **one durable endpoint had two local mailbox projections.** The session holding the
mailbox finished a message's work; the observing session kept reporting that message as
pending and actionable. The concrete shape — a sidecar `state.json` holder plus a
`<name>.state.json` observer in the *same* directory, which a directory-level scan misses —
is recorded in `D:\Projects\pi-bits-doctor\switchboard-pi\src\doctor\checks\ownership.ts`
(`scanSameDir`, `FAULT_CODES.DUPLICATE_MAILBOX`), the detection side of the same bug.

This research models the **semantics** of that incident, not its bytes: the original mailbox
directory is not replayed here, because that detector already has its own tests. The design
question the incident exposes is:

> When two projections share one durable record, what must be true so that neither claims
> current truth it cannot prove — and so that work happens once?

The design answer under test:

- **I1** delivery acknowledgement is a durable per-message record; work state is separate;
- **I2** execution ownership is a server-arbitrated lease carrying a fencing epoch;
- **I3** a projection may only report `actionable` while it can prove it holds the current
  epoch, and must otherwise say `stale` or `unknown`;
- **I4** effects leave the system, so they need their own ordering argument.

## 2. Artifacts

| Path | Lines | What it is |
| --- | --- | --- |
| `native/model.mjs` | 354 | Transition relation, variants `defective` / `corrected` / `corrected-idempotent` |
| `native/explore.mjs` | 113 | Exhaustive BFS to a bound; shortest trace per invariant |
| `quint/split_mailbox_defective.qnt` | 183 | The defective design, in Quint |
| `quint/split_mailbox_corrected.qnt` | 207 | The corrected design, in Quint |
| `fixtures/plug-contract.v1.json` | 92 | Independently specified plug contract: stages, rules R1–R6, five cases |
| `fixtures/run-contract.mjs` | 73 | Fixture runner; knows only the published plug API |
| `doubles/plug-honest.mjs` | 57 | Minimal test double that satisfies the contract |
| `doubles/plug-defective.mjs` | 50 | The same double with the split-mailbox defect |
| `test/model.test.mjs` | 80 | CI checks that the method (not the product) works |

One dev dependency (`@informalsystems/quint@0.35.0`); the native path has none.

## 3. Invariants

Two logical messages, two sessions, one endpoint — small enough to enumerate completely,
large enough for two projections to disagree.

| ID | Statement | Why it matters |
| --- | --- | --- |
| INV-ID-1 | One durable endpoint; projections differ only in local state | Identity must not drift on reconnect |
| INV-OBS-1 | No projection reports `actionable` once the work is terminal | **The incident** |
| INV-OBS-2 | `actionable` implies proof of the current epoch | Observation is a claim needing evidence |
| INV-OWN-1 | A terminal record names its holder and epoch | Ownership is attributed, not assumed |
| INV-DELIV-1 | Ack and work are independent records | Delivery ≠ work |
| INV-EFF-1 | An external side effect happens at most once per logical message | **The finding** |
| INV-DUP-1 | At most one projection may complete the same logical message | Duplicate completion |

Two of these had to be corrected during the work, and both corrections came from the tool
disagreeing with the spec rather than from reading code:

- **INV-DUP-1** first inferred "completed" from `workView === 'done'`, which fires in the
  *corrected* model as soon as an observer legitimately *learns* a finished outcome. Learning
  and completing are different events; the check now tracks a per-projection completion event
  and `encode()` includes it, so the explorer cannot merge distinct states.
- **INV-EFF-1** does not exist in the Quint specs at all (see §8): the Quint models have no
  external world, so the most important invariant in this report is expressible only in the
  native model.

`INV-ID-1` is close to a tautology and is reported as such in §9 — identity is initialised
and never mutated, so the invariant cannot fail. It is kept because a future variant that
lets a session re-identify should make it fail.

## 4. Experiment 1 — the fault, the repair, and the repair's own defect (native, exhaustive)

Reproduce with `npm run explore:defective`, `npm run explore:corrected`,
`npm run explore:idempotent` (all at `--max-steps=10`).

**Defective** — 14,378 states, 79,188 transitions, ~2.0 s:

```
INV-OBS-1 at depth 5: B reports m0 actionable while the work is terminal
  store(m0) → sync(A,m0) → claim(A,m0) → complete(A,m0) → sync(B,m0)
INV-DUP-1 at depth 7: A and B both completed m0
  store(m0) → sync(A,m0) → claim(A,m0) → complete(A,m0) → sync(B,m0) → claim(B,m0) → complete(B,m0)
INV-EFF-1 at depth 7: m0 was executed 2 times in the world
  store(m0) → sync(A,m0) → claim(A,m0) → execute(A,m0) → sync(B,m0) → claim(B,m0) → execute(B,m0)
```

**Corrected** (server ack, server lease, fencing epoch, epoch-proof to act) — 20,154 states,
90,348 transitions, ~2.3 s. `INV-OBS-1`, `INV-OBS-2`, `INV-DUP-1` all hold. But:

```
INV-EFF-1 at depth 7: m0 was executed 2 times in the world
  store(m0) → sync(A,m0) → claim(A,m0) → execute(A,m0) → sync(B,m0) → claim(B,m0) → execute(B,m0)
```

A executed the effect and never completed; B legitimately took the lease at epoch 2 and
executed the effect again. The lease did its job — it ordered the *commits* — and the world
was written twice anyway. This is the class of defect the design would have shipped.

**Corrected-idempotent** (same design plus a logical-idempotency key at the effect boundary)
— 19,522 states, 87,980 transitions, ~2.2 s: no violation at bound 10.

Both intended witnesses stay reachable in the repaired model, so the repair prohibits the
fault without prohibiting the legitimate behaviour:

```
W-ACK-WITHOUT-WORK: store(m0) → sync(A,m0) → ack(A,m0)
W-WORK-WITHOUT-ACK: store(m0) → sync(A,m0) → claim(A,m0) → complete(A,m0)
```

The explorer is deterministic (same bound, same states, same traces, same verdict). It is
**not** a proof for unbounded executions; the bound is printed in every run, and every claim
here is a claim about that bound.

## 5. Experiment 2 — Quint, and what it actually bought

Same two designs, written again from the invariants rather than transcribed:

- `npm run quint:defective` → `❌ invObs1`, `❌ invTruth1` in 50 ms over 200 samples at
  `--max-steps=8`, reproducible with `--seed=0x919862ecef43fbbd`.
- `npm run quint:corrected` → no violation over 3,000 samples at `--max-steps=12`.

**What Quint bought**

1. A second, independently typed encoding. It immediately rejected my first version of the
   completion invariant, which is how the "learning is not completing" distinction got found.
2. Named per-invariant reporting. My first attempt used a composite
   `val safety = and {...}`, which reports only `❌ safety`; with `--invariants` Quint names
   `❌ invObs1`, `❌ invTruth1`. That lesson transfers straight back to the native explorer,
   which now records the shortest trace *per invariant* rather than the first failure.
3. Seeded random exploration, which is the right tool when the state space is too big to
   enumerate.

**What Quint cost** (measured, not estimated)

- One dependency and a JVM toolchain: `quint verify` downloads Apalache 0.62.4 on first use.
- Four typecheck rounds before the corrected spec was clean, for reasons knowable only from
  the errors: actions need an explicit return type (`action f(x: Msg): bool = ...`);
  `unchanged(x)` is not a builtin, so every action must assign every variable; `pure def`
  may not read state; a nullary sum constructor is `Nobody`, not `Nobody()`.
- Random simulation is weaker than exhaustive search on a *finite* state space: 3,000 samples
  visit a fraction of the 20,154 states the native explorer covers at bound 10.
- **The Quint specs model no external world**, so the decisive invariant of this report
  (INV-EFF-1) cannot be expressed in them without a rewrite. Two encodings of the same blind
  spot are not independence.

## 6. Apalache result

`npm run quint:verify` (`--invariant=safety --max-steps=6`, Apalache 0.62.4, Java 21):

```
[ok] No violation found (354280ms).
```

So: a symbolic, exhaustive-up-to-bound check cost **5.9 minutes** of wall clock and one
100 MB toolchain download to confirm what the native explorer says in two seconds. It is a
real capability — it would matter with unbounded counters, symbolic parameters, or a model
too large to enumerate — but at this model size it buys nothing the BFS does not already
give, and it cannot see the side-effect defect either, because the Quint model does not
contain an external world.

## 7. Experiment 3 — contract fixtures and a minimal double

The cheapest artifact, and the one most likely to survive the research:
`fixtures/plug-contract.v1.json` specifies what **any** plug must do, derived from the
published contract (truth ladder, receipt shape, report shape) and the mission's premises —
not from the current implementation. Rules R1–R6 cover: contract words only; `done` only with
`outcome_known`; no local claim of durable work; `actionable` requires ownership proof; ack
and work independent; terminal work is refused rather than repeated.

`run-contract.mjs` executes the five cases against any object exposing `describe` /
`observe` / `complete`, plus three structural checks (stage is a contract word; `done` only
as `outcome_known`; no `source: local` claim of durable work).

- honest double: **5/5 cases pass**
- defective double: **2 cases fail** (`work-without-ack`, `observer-after-owner-finished`,
  the latter on both the observation and the completion refusal)

A fixture suite that passes on both doubles proves nothing, so `test/model.test.mjs` asserts
that the defective double *must* fail. This is the part to adopt first: it is JSON, needs no
JVM, and is the only artifact here that keeps working after the research is forgotten.

## 8. Independent review (Gemini), and what changed because of it

The mission named Gemini as a research partner. Pi has no Gemini provider in its catalog;
`cheaper-inference/gemini-2.5-pro` was retired by the upstream API (HTTP 404), and
`google/gemini-3.8-flash` returned HTTP 429 (quota). The review below arrived from the 429
run before it stopped, and is recorded because it changed the work. It is the closest thing
to an outside opinion this mission got, and its central criticism was correct.

- **INV-DUP-1 measures duplicate *commit*, not duplicate *effect*.** Verbatim consequence:
  "If an un-fenced side effect runs against an external system and then fails at commit,
  INV-DUP-1 reports success." **Accepted and fixed**: that is exactly INV-EFF-1 and the
  `execute` action; the corrected design failed it within a minute of being modelled.
- **INV-DELIV-1 is toothless.** Partly accepted: as written it checks record consistency
  rather than ack/work independence, and the corrected form is near-vacuous. The
  independence claim is carried instead by the two reachability witnesses (§4), which are
  checked. Recorded as a known weak invariant rather than quietly deleted.
- **INV-ID-1 is a tautology.** Accepted, and now stated in §3 and §9 instead of being
  presented as assurance.
- **Circularity:** "the author baked the defect into defective and the desired implementation
  into corrected… the corrected model passes simply because the author wrote the code to
  satisfy the invariant they invented ten minutes earlier." **Accepted as the main threat to
  this report's value**, and the recommended mitigation — add an adversarial environment
  action the author did not tailor — is what produced INV-EFF-1. The mitigation worked
  because an outsider proposed it, which is the honest lesson: the second encoding was not
  independence, a hostile prompt was.
- **Quint is "a decoy and pure maintenance debt."** Partly disputed, with reasons: it caught
  the learning-versus-completing error, and Apalache produced a symbolic check the BFS cannot
  produce. But the maintenance point stands — the Quint specs are not in CI, are not wired to
  the fixtures, and share the native model's blind spot. Recommendation §10 reflects that
  disagreement rather than hiding it.

The partner's operational rules, adopted almost verbatim as §10.

## 9. What this method would still miss

Stated as gaps in the model, not as caveats:

1. **Time.** No clock, no lease expiry, no heartbeat staleness. A lease that is never renewed
   and never revoked is indistinguishable from a live one.
2. **Revocation inside a write.** The model can crash a session and refuse a completion
   without a matching epoch, and it can preempt a lease, but it cannot revoke *between* a
   projection's proof and its write. That interleaving is the classic stale-owner race.
3. **Transport.** Messages are stored or not. No duplicates, reordering, or partial delivery;
   no distinction between "stored" and "the client believes it is stored".
4. **Crash between write and response.** Server writes are atomic here, so the
   `outcome_unknown` class is representable but never exercised.
5. **Authorization.** No scopes, no revocation, no project mismatch. Stable identity is
   modelled; *mutable* authorization is not — precisely where the real system's hardest bugs
   live.
6. **Storage profiles.** Nothing about D1 versus local SQLite semantics; that asymmetry stays
   in the integration tests, where it belongs.
7. **Vacuous invariants.** INV-ID-1 cannot fail in this model; INV-DELIV-1 is weak. They are
   listed so a reader does not mistake coverage for assurance.

## 10. Cost

| Measurement | Value |
| --- | --- |
| Time to a first counterexample (native, from a blank file) | under an hour |
| Native run, bound 10 | 2.0–2.3 s for all three variants |
| Quint run, 200 / 3,000 samples | 0.05 s / 1.7 s |
| Apalache symbolic check, bound 6, incl. download | 354 s |
| Lines, native model + explorer | 467 |
| Lines, both Quint specs | 390 |
| `npm test` (7 checks: three model verdicts, witnesses, determinism, both fixture verdicts) | 3.5 s, no network |

## 11. Recommendation

Adopt, in this order:

1. **The fixture contract (§7) and the invariant catalogue (§3).** Cheap, reviewable, and they
   keep working. Fixtures belong in CI for every plug.
2. **The tiny explorer**, for any slice that arbitrates ownership, merges two writers onto one
   durable record, or crosses a retry boundary with a non-idempotent effect. One hour,
   bounded, bound printed in the output.
3. **Design rule from the finding:** a lease with a fencing epoch is not a licence to perform
   a side effect. Anything that leaves the system must carry a logical idempotency key, and
   the model should be written so that omitting it fails.
4. **Quint / Apalache only as escalation:** unbounded counters, symbolic parameters, or a spec
   that must be read by someone who will not read the implementation.

Do not spend this on UI, transport wiring, config shape or read-only reporting. When every
interaction is a single ACID database transaction, ship — integration tests and constraints
are cheaper and catch more.

**Trigger (proposed to Lucy, not yet ratified):** spend the hour when a slice (a) arbitrates
ownership or leases, (b) merges two writers onto one durable record, or (c) claims idempotency
across a retry boundary. Never otherwise.

## 12. Reproduce

```
cd research/verification
npm ci
npm test                     # 7/7: three model verdicts, witnesses, determinism, fixtures
npm run explore:defective     # exit 1: INV-OBS-1 d5, INV-DUP-1 d7, INV-EFF-1 d7
npm run explore:corrected     # exit 1: INV-EFF-1 d7  ← the finding
npm run explore:idempotent    # exit 0: no violation at bound 10
npm run quint:typecheck
npm run quint:defective       # ❌ invObs1, ❌ invTruth1
npm run quint:corrected       # no violation, 3,000 samples
npm run quint:verify          # Apalache: [ok] No violation found (354280ms)
```

## 13. Limits of this report

- Every verdict is bounded. "No violation" means "none within the printed bound".
- Models are fictional and minimal; the incident is represented by its semantics only.
- One author wrote all three variants, so they share blind spots. The mitigation that actually
  worked was an adversarial prompt proposing an action the author had not modelled — not a
  second encoding of the same design.
- `quint verify` needs network once (Apalache download) and Java 21; both were available.
- INV-ID-1 and INV-DELIV-1 are weak or vacuous as written and are labelled so.
