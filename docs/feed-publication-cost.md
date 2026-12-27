# Publication time and landing figures

The upgrade inserts a receipt for old listings once (including expired listings), preserving any saved timestamp and withdrawal history. The migration takes a listing-writer lock only for its transaction so no old writer can insert between backfill and trigger installation. Afterward the listing insert and receipt commit together; a re-ingested row keeps its original publication time and changes receipt visibility only when its expired state changes. A delete or reinsert keeps the receipt. Old application writers still work during the rolling release. Withdrawal time remains the time the feed observes it, rather than changing the seven-day announcement window to ingest time.

The feed reads the indexed live/latest page (at most 100), new or still-recent withdrawals, and still-live restoration receipts. A restoration is still offered outside the page until the listing expires again. No GET scans and inserts all listings. Retired withdrawal windows are excluded by separate index ranges; a per-id lookup and an array of actual new dead ids avoid a catalogue-sized hash join. Query work still scales with actual withdrawals in the window and durable restoration receipts, which cannot be dropped without changing the feed.

Home summaries and landing totals/hiring are held separately by store and filters; pagination reuses totals but reads current visible rows. In production a warm cache serves the last successful figures immediately and starts a single refresh per key upon access after three minutes (WORK_LANDING_CACHE_MS can override); cold reads join one initial read, a failed refresh preserves the last value and backs off for up to 30 seconds. Home totals are warmed at startup. The existing whole city/field index keeps its own previous 15-minute default. This is per process, not a distributed cache, and deliberately allows brief figures lag; the presence of a newly populated page is checked using current rows.

## Measured before/after

Run `npm test -- --strict feed-incremental`. Both versions use the same disk-backed PGlite PostgreSQL engine fixture: 60,000 existing synthetic listings, including 10,000 expired rows with old withdrawal receipts, and a preserved pre-upgrade receipt. After the first serve, insert one listing and expire one old live listing; measure the second serve's actual SQL using EXPLAIN ANALYZE inside a savepoint rolled back before the actual statement. The sums are actual relation tuples visited (rows plus filter removals times loops), not estimated cost or physical disk pages. Feed items, withdrawal and restoration are asserted. On the original branch, the new test fails at 450,055 tuples; with this change it passes at 153 tuples (99.966% lower). No production database or provider was used.

### Before (dc7334e9)

```text
ModifyTable work_feed_publications  rows=0 loops=1 filtered=0
  Seq Scan work_listings  rows=60001 loops=1 filtered=0
Limit   rows=50 loops=1 filtered=0
  Sort   rows=50 loops=1 filtered=0
    Hash Join   rows=50000 loops=1 filtered=0
      Index Scan work_listings work_listings_company_slug rows=50000 loops=1 filtered=0
      Hash   rows=60001 loops=1 filtered=0
        Seq Scan work_feed_publications  rows=60001 loops=1 filtered=0
ModifyTable work_feed_publications  rows=0 loops=1 filtered=0
  Function Scan   rows=50 loops=1 filtered=0
Sort   rows=1 loops=1 filtered=0
  Hash Join   rows=10001 loops=1 filtered=0
    Seq Scan work_feed_publications  rows=60001 loops=1 filtered=0
    Hash   rows=50000 loops=1 filtered=0
      Index Scan work_listings work_listings_company_slug rows=50000 loops=1 filtered=0
  ModifyTable work_feed_publications  rows=0 loops=1 filtered=0
    Hash Join   rows=1 loops=1 filtered=0
      CTE Scan   rows=10001 loops=1 filtered=0
      Hash   rows=50001 loops=1 filtered=0
        Seq Scan work_feed_publications  rows=50001 loops=1 filtered=10000
  CTE Scan   rows=1 loops=1 filtered=10000
Hash Join   rows=0 loops=1 filtered=0
  Index Scan work_listings work_listings_company_slug rows=50000 loops=1 filtered=0
  Hash   rows=10001 loops=1 filtered=0
    Seq Scan work_feed_publications  rows=10001 loops=1 filtered=50000
ModifyTable work_feed_publications  rows=0 loops=1 filtered=0
  Index Scan work_feed_publications work_feed_publications_pkey rows=0 loops=1 filtered=50
Feed second read: 450055 relation rows across 6 statements
```

### After

```text
Limit   rows=50 loops=1 filtered=0
  Nested Loop   rows=50 loops=1 filtered=0
    Index Only Scan work_feed_publications work_feed_live_order rows=50 loops=1 filtered=0
    Index Scan work_listings work_listings_pkey rows=1 loops=50 filtered=0
Sort   rows=1 loops=1 filtered=0
  Nested Loop   rows=1 loops=1 filtered=0
    Append   rows=1 loops=1 filtered=0
      Bitmap Heap Scan work_feed_publications  rows=1 loops=1 filtered=0
        Bitmap Index Scan  work_feed_dead_window rows=2 loops=1 filtered=0
      Index Only Scan work_feed_publications work_feed_dead_window rows=0 loops=1 filtered=0
    Limit   rows=0 loops=1 filtered=0
      Index Scan work_listings work_listings_pkey rows=0 loops=1 filtered=1
  ModifyTable work_feed_publications  rows=0 loops=1 filtered=0
    CTE Scan   rows=1 loops=1 filtered=0
    Bitmap Heap Scan work_feed_publications  rows=1 loops=1 filtered=0
      Bitmap Index Scan  work_feed_publications_pkey rows=1 loops=1 filtered=0
  CTE Scan   rows=1 loops=1 filtered=0
Nested Loop   rows=0 loops=1 filtered=0
  Bitmap Heap Scan work_feed_publications  rows=0 loops=1 filtered=0
    Bitmap Index Scan  work_feed_restorable rows=0 loops=1 filtered=0
  Subquery Scan   rows=0 loops=0 filtered=0
    Limit   rows=0 loops=0 filtered=0
      Index Scan work_listings work_listings_pkey rows=0 loops=0 filtered=0
ModifyTable work_feed_publications  rows=0 loops=1 filtered=0
  Bitmap Heap Scan work_feed_publications  rows=0 loops=1 filtered=50
    Bitmap Index Scan  work_feed_publications_pkey rows=50 loops=1 filtered=0
Feed second read: 153 relation rows across 4 statements
```

This demonstrates the plan and semantics on the fixture, not production lock timing or physical I/O. Actual work is proportional to the rows being returned or marked, not the number of historical listings; large real restoration/withdrawal responses are intentionally not truncated.
