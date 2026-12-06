-- SWB-EFFICIENCY-001 (attempt 1) — record of the hotfix indexes Lucy already
-- applied directly on the live staging D1 (database 3411d8e3-9348-4a29-8e43-19b33fa59464,
-- 5 Dec UTC). This migration reconciles the repository with that hotfix state;
-- it is additive only and idempotent (IF NOT EXISTS), so boards that already
-- carry the live indexes are unchanged and boards that do not get exactly the
-- same three indexes. No table, column or row is modified or removed.
--
-- Evidence of the live hotfix (reported by Lucy, verified lookups):
--   - missing-ID lookup 1120 -> 0 rows; existing 2 rows; both plans use the
--     exact project_id+id index
--   - board recent list: same 20 result rows, exact equality, 4479 -> 59 reads,
--     no temporary sort
--
-- Index names and columns below are byte-exact with the live hotfix:
--   idx_messages_project_id             ON messages(project_id,id)
--   idx_archived_messages_project_id    ON archived_messages(project_id,id)
--   idx_messages_project_created_at     ON messages(project_id,created_at DESC)

CREATE INDEX IF NOT EXISTS idx_messages_project_id
  ON messages(project_id, id);

CREATE INDEX IF NOT EXISTS idx_archived_messages_project_id
  ON archived_messages(project_id, id);

CREATE INDEX IF NOT EXISTS idx_messages_project_created_at
  ON messages(project_id, created_at DESC);
