-- phase: expand
-- One initial backfill (including legacy/expired rows), then each new listing owns its immutable feed receipt.
-- A listing and its receipt commit or roll back together, including writes by an N-1 process.
-- Serialize with listing writers until the trigger is installed; plain reads need not stop.
LOCK TABLE work_listings IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE work_feed_publications ADD COLUMN live boolean NOT NULL DEFAULT false;

INSERT INTO work_feed_publications (source_id, occurred_at, live)
SELECT id, COALESCE(NULLIF(posted_at, ''), first_seen_at), NOT expired
FROM work_listings
ON CONFLICT (source_id) DO UPDATE SET
    occurred_at = COALESCE(work_feed_publications.occurred_at, EXCLUDED.occurred_at),
    live = EXCLUDED.live;
-- Receipts for deleted listings remain, with live=false. Never erase an earlier restoration/withdrawal receipt.

CREATE FUNCTION work_listing_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.id <> NEW.id) THEN
        UPDATE work_feed_publications SET live = false WHERE source_id = OLD.id AND live = true;
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.id = NEW.id THEN
        -- Ordinary ingest refreshes the board's date and fields constantly. Only a change of visibility needs a write.
        IF OLD.expired IS DISTINCT FROM NEW.expired THEN
            UPDATE work_feed_publications SET live = NOT NEW.expired WHERE source_id = NEW.id;
        END IF;
    ELSE
        INSERT INTO work_feed_publications (source_id, occurred_at, live)
        VALUES (NEW.id, COALESCE(NULLIF(NEW.posted_at, ''), NEW.first_seen_at), NOT NEW.expired)
        ON CONFLICT (source_id) DO UPDATE SET
            occurred_at = COALESCE(work_feed_publications.occurred_at, EXCLUDED.occurred_at),
            live = EXCLUDED.live;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER work_listing_publication_change
AFTER INSERT OR DELETE OR UPDATE OF expired, id ON work_listings
FOR EACH ROW EXECUTE FUNCTION work_listing_publication();

CREATE INDEX work_feed_live_order ON work_feed_publications (occurred_at DESC, source_id DESC) WHERE live = true;
CREATE INDEX work_feed_dead_window ON work_feed_publications (withdrawn_at, source_id) WHERE live = false;
CREATE INDEX work_feed_restorable ON work_feed_publications (source_id) WHERE live = true AND withdrawn = true;
