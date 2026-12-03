# SWB-DIAG-001 — Doorbell and message discovery

**Status:** diagnosis only. No repair applied, no config changed, no mail cleared,
no message acknowledged beyond what the client had already recorded as received.

**Observed 03 December 2026.** Lucy's roll call (`pi-rollcall-20261203-1104`) was
stored in Switchboard. At 11:16 Pi Bits still reported fresh heartbeats, and
neither message was acknowledged.

## Finding

The messages stop in the **local doorbell policy**, before any transport
question. Server storage, routing, sequencing and sync were all healthy. A fresh
heartbeat proves the transport works; it cannot prove work was discoverable.

There are **two distinct failures producing one symptom** ("Lucy sees silence").
They must not be collapsed into one fix.

### A. NEVER DISPATCHED — endpoint `pi-switchboard`

Message id `pi-rollcall-20261203-1104-pi-switchboard`, sender `lucy-chat`,
`recipientType: endpoint`, `recipientId: pi-switchboard`, kind `task.request.v1`,
ack field `received`.

- The message is present and complete in local state: **delivery worked**.
- There is **no wake record** for it. The doorbell holds 4 records, every one
  `MAIL_PERSISTED`, all older messages.
- `doorbell.prefs.enabled = false`.
- No config file exists for this endpoint (neither
  `C:\Users\Matmus\.pi\agent\switchboard.json` nor
  `D:\Projects\switchboard\.pi\switchboard.json`), so defaults apply.

Defaults (`switchboard-pi/src/config.mjs`): `enabled: false`,
`allowedSenders: []` (fails closed), `wakeKinds: ["job/assignment.v1"]`.

The three closed gates, in `policy.ts` evaluation order, for this exact message:

| # | Gate | Outcome |
|---|---|---|
| 2 | `wakeEnabled` false | `STORE_ONLY` "wake-disabled" |
| 3 | `allowedSenders` empty | `DENY` "sender-not-authorised" |
| 8 | `task.request.v1` not a wake/continuation kind, not a waiting reply | `STORE_ONLY` "informational-kind" |

Any one alone is sufficient. **The roll call could never have woken this
endpoint, by design.** Transport health is irrelevant to it.

### B. DISPATCHED BUT SILENT — endpoint `pi-doorbell-pibits`

Message id `pi-rollcall-20261203-1104-pi-doorbell-pibits`, kind
`task.request.v1`, a per-endpoint copy addressed to that endpoint.

That install has a project config at `D:\Projects\pi-bits\.pi\switchboard.json`:
`enabled: true`, `allowedSenders: ["lucy-chat"]`, `wakeKinds:`
`["job/assignment.v1", "task.request.v1", "chat/text.v1"]`, `autoPoll: true`,
its own `statePath`/`tokenFile`.

Its wake fired: `MAIL_PERSISTED → ELIGIBLE → REQUESTED → OBSERVED → ACCEPTED`.
The agent ran, and **no reply was sent** to the sender, so Lucy still saw silence.
That is an agent-behaviour gap — a woken run must end in an explicit reply — not a
delivery fault. Reported by that session as demonstrated fixed by an explicit
reply plus ack.

## Why the two halves look contradictory

Same code, different configuration. One endpoint was opted in; the other never
was. `wakeKinds` in the working config includes `task.request.v1`; the default
does not.

## Secondary defects (operator-facing false signals)

1. `swb_status` prints `kill switch: C:\Users\Matmus\.pi\agent\switchboard\doorbell.off`
   unconditionally (`runtime.ts:668`), while that file does not exist. The
   `KILL SWITCH ACTIVE` marker only appears when genuinely engaged. An operator
   reading the path concludes someone pulled the switch.
2. `Pending actionable: N` counts only wake records in
   `MAIL_PERSISTED`/`WAKE_ELIGIBLE`. A stored message with no wake record is
   invisible to it, and so is one that already reached `JOB_ACCEPTED` — the
   pi-doorbell-pibits copy sat in `JOB_ACCEPTED` and read 0 pending while work
   was outstanding. The count can look healthy while outstanding work is missing
   from it.
3. Manual discovery works only if an agent already knows to call `swb_inbox` and
   read. Nothing surfaces stored-but-undispatched messages as work.

## Installed versus development revisions

Upgrading would **not** have fixed this. On
`origin/swb-wrji-002/client-bridge` (`2e0785c0`) the discovery counter is
unchanged: it still counts only wake records, so a stored message with no wake
record stays invisible.

Installed: client `724dead`, Studio `633f4be`. Neither version caused the
failure; the difference is configuration.

## Smallest proposed fix (staged, none applied)

1. **Configuration only** — reversible, no code. Give `pi-switchboard` its own
   config mirroring the working endpoint: `enabled: true`,
   `allowedSenders: ["lucy-chat"]`, explicit `wakeKinds`. Cost: nothing.
   Risk: any `lucy-chat` message in those kinds wakes Pi, so the kind list should
   be explicit rather than including `chat/text.v1`.
2. **One-line truth fix** in `statusReport`: report the kill-switch path only
   when engaged, or label it `path (not engaged)`.
3. **Smallest structural discovery fix**: include stored-but-never-dispatched
   messages addressed to this endpoint in status output with their adjudicated
   reason (`wake-disabled`, `informational-kind`), so an operator or agent sees
   why a message is not work instead of a bare count.

## Decisions required

- Whether fix 1 is authorised for `pi-switchboard`.
- Whether `task.request.v1` should be wake-eligible, or whether real assignments
  should use `job/assignment.v1` and roll calls remain non-waking.

## Reproduce

Read-only, no mail touched:

1. `swb_status` — observe `Doorbell: disabled` and the kill-switch path.
2. Parse `C:\Users\Matmus\.pi\agent\switchboard\state.json`:
   `doorbell.prefs.enabled` is `false`; `doorbell.wakes` contains no record whose
   `messageId` is the roll call; every record is `MAIL_PERSISTED`.
3. Confirm the roll call is present in `inbox` with `ack: "received"`.
4. Compare with `D:\Projects\pi-bits\.pi\switchboard.json`, where `enabled` is
   `true` and `task.request.v1` is a wake kind.
