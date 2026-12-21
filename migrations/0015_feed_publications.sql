-- phase: expand
-- Internal receipt of Work listings that were actually served in GET /api/v1/feed/public, so when a
-- previously-served listing later expires or is removed the feed can send an explicit withdrawal to
-- OpenVibe.Network, and a republished listing outside the page limit can be restored at its original position.
-- Only the listing id and whether its withdrawal was announced are stored (never title/company/salary/excerpt).
CREATE TABLE IF NOT EXISTS work_feed_publications (
    source_id  text COLLATE "C" PRIMARY KEY,
    withdrawn  boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
