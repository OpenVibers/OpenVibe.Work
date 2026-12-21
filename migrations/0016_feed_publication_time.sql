-- phase: expand
-- Preserve each tracked Work listing's original feed publication time across re-ingestion (changed or missing
-- source dates) and repeated withdrawal/restoration, so restored cards return at their original position while
-- salary, company, title and other public fields refresh. Only the listing id, time and withdrawal flag are stored.
ALTER TABLE work_feed_publications
    ADD COLUMN IF NOT EXISTS occurred_at text COLLATE "C";
UPDATE work_feed_publications p
   SET occurred_at = COALESCE(NULLIF(l.posted_at, ''), l.first_seen_at)
  FROM work_listings l
 WHERE l.id = p.source_id AND p.occurred_at IS NULL;
