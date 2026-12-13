-- SWB-TERRORBATS-ALPHA-002 (Lucy Alpha findings 1, 3, 5): truthful
-- assignability and clock-out economy.
--
-- 1. `endpoint_status.receiving` records the client's declared receive
--    readiness, set by clock-in. Assignability on every surface requires
--    role='agent' AND state='available' AND presence fresh AND receiving=1
--    AND a live credential with 'read' scope. An authenticated identity
--    alone is not evidence of readiness; a write-only credential can never
--    receive, and a client that has not established its receive route must
--    clock in with receiving:false. The flag is additive and defaults to 0,
--    so existing rows become non-assignable until their next clock-in —
--    that is the honest state for an identity that never announced
--    receiving readiness.
--
-- 2. Partial index for unacked deliveries: clock-out's outstanding-work
--    report and the board's unacked count walk only unacked rows instead of
--    scanning each recipient's full (acknowledged-inclusive) mailbox.
--
-- Additive only: new column (nullable-safe default 0) and new indexes; no
-- existing row, table or constraint is modified.

ALTER TABLE endpoint_status ADD COLUMN receiving INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_deliveries_unacked
  ON message_deliveries (project_id, recipient_id)
  WHERE status != 'ACKNOWLEDGED';
