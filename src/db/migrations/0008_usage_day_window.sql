-- SWB-ECON-GOV-001: repair the existing usage governor.
--
-- Free-tier counters (Workers requests, D1 rows read/written) reset every UTC
-- day, but usage_accounting was created with a 30-day cycle and had no read
-- budget at all. Additive only: no counter or limit row is deleted.
--
-- Compatibility policy for operators, applied below and in the schema repair
-- (ensureUsageDayWindow):
--   * max_requests / max_rows_written are rewritten ONLY where they still hold
--     the untouched legacy monthly default (3,000,000 = 100k/day x 30). A cap
--     deliberately customised by an operator is never rescaled silently.
--   * rows_read / rows_written / request_count become per-UTC-day flows. A
--     month of usage cannot be attributed to one day, so the window is anchored
--     at the row's last update and the normal rollover zeroes the flows on the
--     first read. A fresh window under-reports; it never throttles on
--     month-old usage.
--   * storage_bytes stays a gauge and is never reset.

ALTER TABLE usage_accounting ADD COLUMN max_rows_read INTEGER NOT NULL DEFAULT 2000000;
ALTER TABLE usage_accounting ADD COLUMN day_start_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_accounting ADD COLUMN last_status TEXT;
ALTER TABLE usage_accounting ADD COLUMN rows_read_estimated INTEGER NOT NULL DEFAULT 0;

UPDATE usage_accounting SET max_requests = 100000 WHERE max_requests = 3000000;
UPDATE usage_accounting SET max_rows_written = 100000 WHERE max_rows_written = 3000000;
UPDATE usage_accounting
   SET day_start_at = (updated_at / 86400000) * 86400000
 WHERE day_start_at = 0;
