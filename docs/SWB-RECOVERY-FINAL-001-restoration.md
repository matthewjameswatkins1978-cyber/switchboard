# SWB-RECOVERY-FINAL-001 — Restoration and Rollback Procedure

Status: **prepared, not executed**. The owner HOLD is absolute: every step below
that touches a hosted service requires Matthew's explicit authorisation. This
document exists so that authorisation is the only thing standing between the
verified candidate and a bounded, reversible restoration.

Candidate: `swb/rc-20261209-consolidated` @ `82fb2ff`
(merge of PR #20 `30c7829` + PR #21 `88456e2` onto release base `3ef68d5`).
Full suite 53 files / 370 passed / 3 skipped / 0 failed; `tsc --noEmit` clean.

---

## 1. What is being restored

The Switchboard Worker (server) with three behaviour changes over the last
known-good release:

1. **Bounded watermark inbox read** (PR #20) — routine polling no longer pays
   COUNT/OFFSET over the whole mailbox; legacy limit/offset path unchanged.
2. **Governor repair** (PR #21) — per-UTC-day usage windows, rows read included
   in the warning level, real D1 `rows_read` cost where metadata is available
   (labelled estimates otherwise), transition-once warnings, non-urgent-only
   throttle at 100%, `advice.recommendedNextPollMs` on watermark reads at ≥75%.
3. **Migration 0008** — additive columns on `usage_accounting`
   (`max_rows_read`, `day_start_at`, `last_status`, `rows_read_estimated`).
   Additive only; no data is rewritten or deleted. `ensureUsageDayWindow`
   self-heals a database that has not run 0008, so even a skipped migration
   degrades to self-repair, not outage.

## 2. Pre-flight (authorised operator, ~5 minutes)

1. Confirm the candidate SHA on origin: `82fb2ff` on `swb/rc-20261209-consolidated`.
2. Confirm staging D1 `switchboard-staging` (`3411d8e3-9348-4a29-8e43-19b33fa59464`)
   is reachable and note current `usage_accounting` row count (baseline for rollback).
3. Confirm KV `OAUTH_KV` (`793a7d725bfd450fb445c568af15541a`) untouched by this
   release — SWB-KV-001 behaviour is already live and this candidate does not
   modify OAuth paths.
4. Budget clock: note the current UTC day; the first post-restore sync writes a
   fresh daily usage row anchored at that day.

## 3. Restoration (bounded canary first)

**Canary scope and stop conditions (explicit):**

- Deploy the candidate **to staging only**
  (`https://switchboard-staging.matthewjameswatkins1978.workers.dev`).
- Cost limit: the deploy itself plus **at most 50 synthetic poll requests**
  (~100 D1 rows read, ~60 rows written — fractions of a cent at free-tier
  rates; nothing beyond the free tier is authorised by this procedure).
- Monitoring: after deploy, one `/health` GET, one authenticated synthetic
  `get_inbox` watermark read against a test endpoint, one `get_report` read.
  Success = 200/valid JSON, `windowStartAt` = current UTC day,
  `rowsReadEstimated` present and labelled.
- **Stop conditions (any one halts the canary and triggers rollback):**
  - `/health` not 200 within 60 s of deploy;
  - any 500 on the three synthetic calls;
  - `usage_accounting` row count growing by more than 1 per poll;
  - any D1 error mentioning a missing column (would indicate 0008 did not
    apply AND `ensureUsageDayWindow` failed — unexpected; see §5).

**Promotion:** staging observed stable for one full UTC-day rollover
(a cron tick is sufficient; the scheduled handler runs the same bounded
housekeeping profile the qualification test exercised) → production deploy.
Production gets the same three-call check. No data migration runs on
production beyond the additive 0008.

## 4. Rollback

- **Deploy-level:** `wrangler versions rollback` (or redeploy the previous
  worker version). The code change is stateless; rollback is immediate.
- **Data-level:** none required. 0008 is additive; the pre-0008 schema remains
  valid for the old code because every new column is nullable and
  `ensureUsageDayWindow` is on-demand. A rollback leaves the added columns in
  place, unused — harmless, and no cleanup is authorised or needed.
- **Usage-accounting caveat:** rows created while the candidate ran use daily
  windows. The old code reads them with its 30-day lens; counters may
  under-report until the next window. This is the documented under-report,
  never an over-throttle.
- **Client compatibility:** Pi 2's client at `135ce15`/merged `#22` tolerates
  both old and new response shapes (`advice` absent = keep own cadence;
  `total: null` handled). Rollback does not require a client change.

## 5. Known limits of this procedure (hosted-only verification remains)

The following could not be verified locally and remain explicitly outstanding:

1. **Remote D1 `rows_read` metadata** — whether production D1 reports
   `meta.rows_read` per statement (local wrangler reports only `meta.duration`).
   If it does not, the governor runs in labelled-estimate mode, which is
   correct but less precise. One authorised read-only synthetic call settles it.
2. **Real cron activation** — the scheduled handler is verified by test and by
   the qualification drain, but the hosted schedules API was 401 during the
   hold; activation state must be confirmed at restoration time.
3. **Sustained multi-day hosted behaviour** — the canary covers one rollover;
   a full week of idle floors is observable only in production telemetry.
4. **Actual canary cost** — the numbers in §3 are free-tier bounds, not an
   invoice; nothing in this procedure authorises paid usage.
