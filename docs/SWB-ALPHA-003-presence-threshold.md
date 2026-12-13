# Presence threshold: 900 seconds — detection versus economy (SWB-TERRORBATS-ALPHA-003)

## Contract

`stalePresenceThresholdMs = 900_000` (15 minutes) is the single server-side
boundary at which an agent's presence is treated as stale and its
`assignable` flag drops to `false` on every surface (board, single status,
clock-in response). It is evaluated from the durable `last_heartbeat_at` on
every read — no background scanner, no extra heartbeat infrastructure.

## Why 900s

| Quantity | Value | Source |
| --- | --- | --- |
| Idle sync cadence advised to clients | 180s | `idleCadenceMs` |
| Worst-case budget multiplier | 3.0 (EXCEEDED_100) | budget governor |
| Worst-case advised sync gap | 540s | 180s × 3.0 |
| Stale threshold | **900s** | `stalePresenceThresholdMs` |

A healthy idle agent that follows the server's own backoff advice on a
budget-exhausted project syncs at most every 540s. The threshold dominates
that worst case with ~1.7× margin, so an agent doing exactly what the server
told it to do is never wrongly evicted from the assignable pool. At the
other end, a crashed or killed agent is provably out of the pool within 15
minutes — bounded staleness, not unbounded.

## The trade-off, stated honestly

- **Shorter threshold (e.g. the original 180s)** detects crashes faster but
  was *wrong*: it declared healthy idle agents stale whenever the budget
  governor advised 540s gaps — the server punishing agents for obeying the
  server. False staleness is an availability bug (work silently unrouted).
- **Longer threshold** wastes capacity: a dead agent stays "assignable"
  longer and a dispatcher may route to it. The bounded unacked-delivery
  count at clock-out and the sync-failure backoff limit the damage, but they
  do not eliminate it.
- **900s** buys crash detection within one wall-clock quarter-hour while
  guaranteeing zero false evictions of advice-following agents across the
  entire budget envelope (HEALTHY 1.0 through EXCEEDED_100 3.0).

## Deliberately NOT introduced

No additional heartbeat infrastructure: no ping endpoint, no background
reaper, no client-side keepalive timer. Presence freshness is already
carried by the two calls every client makes anyway (`sync` and any status
write), and both refresh `last_heartbeat_at`. A dedicated heartbeat channel
would add traffic on exactly the budget-constrained projects where it
matters most, for detection the threshold already bounds.

## When to revisit

If the budget governor's multipliers ever exceed 6.0 (worst advised gap
1080s > 900s), the threshold must move with them — the invariant is
`stalePresenceThresholdMs > idleCadenceMs × maxCadenceMultiplier`, asserted
by `tests/adversarial/alpha002-terrorbat.test.ts` (B5) and
`tests/unit/timings.test.ts`.
