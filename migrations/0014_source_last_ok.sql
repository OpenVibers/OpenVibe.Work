-- phase: expand
-- The Sources page names the latest successful refresh even when the latest attempt failed.
ALTER TABLE work_source_fetches ADD COLUMN IF NOT EXISTS last_ok_at text;
UPDATE work_source_fetches SET last_ok_at = COALESCE(finished_at, started_at) WHERE ok = true AND last_ok_at IS NULL;
