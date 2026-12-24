-- phase: expand
-- When each tracked Work listing last left the feed, so GET /api/v1/feed/public names a withdrawal for a bounded window
-- (server/feed-source.js WITHDRAWN_DAYS) instead of naming every listing that ever expired in every answer for good.
-- NULL while the listing is live; set when it expires or is removed, cleared when it comes back. Rows already withdrawn
-- get their time on the first read after this runs, so their withdrawal is still announced for a full window.
ALTER TABLE work_feed_publications
    ADD COLUMN IF NOT EXISTS withdrawn_at text COLLATE "C";
