'use strict';

/**
 * Work's newest public listings, for the one network feed (openvibe-shared/feed-source, plan 10c: "feed coverage v2:
 * every site in the feed, one shared way"). Network's site-feeds reads GET /api/v1/feed/public from every open site,
 * so Work publishes its own list here instead of relying on a hand-written reader in Network.
 *
 * Only what /api/v1/jobs already shows publicly: live (non-expired) listings, mapped to feed.item@1 with a Work URL,
 * the title and a short plain-text line (company, place, workplace, type, pay and the stored excerpt). A listing with
 * no usable posted_at/first_seen_at is left out so the shared normaliseItem never receives an invalid time. No actor,
 * no source rows, no saved searches or applications, no personal data.
 *
 * Withdrawals and restoration: a non-expired listing that drops out of the page limit is active history and stays in
 * the feed untouched; it is never withdrawn. Every item actually served is recorded in the internal
 * `work_feed_publications` table (listing id only, never content). A later response includes
 * `withdrawn: [{ type: 'job', id }]` for each previously-served listing that is no longer live (expired, removed or
 * past its deadline) and left within the last WITHDRAWN_DAYS (named on every read in that window, then dropped),
 * covering the oldest/newest edge, the last item, an empty feed, rows beyond the page limit and ETag/304 refreshes.
 * If a previously-withdrawn listing becomes live again, its durable receipt is kept across every reader and write
 * retry, and it is returned in `restored: [item]` with its original publication timestamp whenever
 * it is outside the current page so Network can restore its card in place.
 * Withdrawal always wins over items/restored before serialization and the ETag, so a racing state change can never
 * leave the same listing in both lists.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const store = require('./jobs/store');
const listing = require('./render/listing');
const { stripHtml } = require('./jobs/text');

const SITE = 'work';
const SITE_NAME = 'Work';
const ORIGIN = 'https://openvibe.work';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const TYPE = 'job';
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;

// How long a withdrawal is announced after the listing left. Expired listings are kept forever and every listing is
// tracked, so without a bound every listing that ever expired would be named in every answer (about 500 a day) and
// Network would delete each one again on every changed read. A week covers Network missing reads for days.
const WITHDRAWN_DAYS = 7;
// A tracked listing this answer serves as live (in `items` or `restored`) starts a fresh withdrawal window when it
// next leaves. Cleared for exactly the rows served, after the answer is decided: a listing relisted while a read is
// under way is still restored by that read, so Network writes its card back and its next expiry must be announced.
const SERVED_AGAIN_SQL = `UPDATE work_feed_publications
    SET withdrawn_at = NULL
    WHERE source_id = ANY($1::text[]) AND withdrawn_at IS NOT NULL`;
// One statement derives the dead set and persists its withdrawal receipt, so an expiry that lands during this
// request cannot be announced without also recording withdrawn=true (and therefore remaining restorable later).
// $1 is now (a listing leaving now starts its window), $2 the oldest withdrawal still announced.
const WITHDRAWN_SQL = `WITH dead AS (
    SELECT p.source_id, p.withdrawn_at
    FROM work_feed_publications p
    LEFT JOIN work_listings l
      ON l.id = p.source_id AND l.expired = false
    WHERE l.id IS NULL
), marked AS (
    UPDATE work_feed_publications p
    SET withdrawn = true, withdrawn_at = $1
    FROM dead d
    WHERE p.source_id = d.source_id AND p.withdrawn_at IS NULL
)
SELECT source_id FROM dead WHERE withdrawn_at IS NULL OR withdrawn_at >= $2 ORDER BY source_id ASC`;
// A restoration receipt is never cleared by a GET: Network may fail its write/rollback after this response, and a
// later opening can move a formerly-served row below the page. While the listing stays live, `withdrawn=true`
// keeps it available in `restored` whenever it is outside the page; expiry marks the same row withdrawn again.
const RESTORED_SQL = `SELECT l.id, l.title, l.company, l.location, l.remote, l.job_type, l.salary, l.excerpt,
           l.posted_at, l.first_seen_at, p.occurred_at AS feed_occurred_at
    FROM work_feed_publications p
    JOIN work_listings l ON l.id = p.source_id
    WHERE p.withdrawn = true AND l.expired = false`;

const clean = (v, n) => stripHtml(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const isoOf = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

/** One work_listings row → one feed item, or null when it has no usable time or title. */
function itemOf(row) {
    if (!row || !row.id) return null;
    const at = isoOf(row.feed_occurred_at) || isoOf(row.posted_at) || isoOf(row.first_seen_at);
    if (!at) return null;
    const l = listing.meta(row);
    const title = clean(l.title, 300);
    if (!title) return null;
    const parts = [];
    const company = clean(l.company, 160);
    if (company) parts.push(company);
    const place = clean(listing.placeOf(l), 120);
    if (place) parts.push(place);
    if (l.remote) parts.push('Remote');
    const type = clean(listing.jobTypeLabel(l.job_type), 80);
    if (type) parts.push(type);
    const salary = clean(l.salary, 120);
    if (salary) parts.push(salary);
    const excerpt = clean(listing.plainExcerpt(row), 300);
    if (excerpt) parts.push(excerpt);
    const text = parts.join(' · ').slice(0, 500).trim();
    return {
        id: row.id,
        type: TYPE,
        kind: 'work',
        title,
        text,
        url: `${ORIGIN}/jobs/${encodeURIComponent(row.id)}`,
        at,
    };
}

function clampLimit(value) {
    const asked = Number.parseInt(String(value == null ? DEFAULT_LIMIT : value), 10);
    return Number.isFinite(asked) ? Math.min(MAX_LIMIT, Math.max(1, asked)) : DEFAULT_LIMIT;
}

function sortItems(items) {
    items.sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) || a.type.localeCompare(b.type));
    return items;
}

/** The newest live public listings, bounded (the shared source clamps to 1..100 too). */
async function list(s, { limit = DEFAULT_LIMIT } = {}) {
    const n = clampLimit(limit);
    const rows = await store.listFeed(s, n);
    return sortItems((Array.isArray(rows) ? rows : []).map(itemOf).filter(Boolean));
}

/**
 * Read the current public items, record the ones actually served in work_feed_publications, and return enough for
 * dependants to stop showing dead rows and restore live rows that left the page.
 * The page read, tracking, withdrawal discipline and restoration query run in one transaction so a listing cannot be
 * recorded after expiring without appearing in `withdrawn`.
 */
async function serve(s, { limit = DEFAULT_LIMIT } = {}) {
    if (!s || !s.db || typeof s.tx !== 'function' || typeof s.db.query !== 'function' || typeof s.db.many !== 'function') {
        throw new TypeError('serve: store s.tx, s.db.query and s.db.many are required');
    }
    const n = clampLimit(limit);
    return await s.tx(async () => {
        // Track every existing listing, not only the rows this page serves: cards Network wrote from the retired
        // /api/v1/jobs reader (or legacy history) are then explicitly withdrawn when the listing expires, while live
        // rows outside the page stay active history and are tracked for a later withdrawal or restoration. Capture
        // the original publication time once; re-ingestion must not move a job's feed position or overwrite it.
        // Once set it is never rewritten by a steady GET/304.
        await s.db.query(
            `INSERT INTO work_feed_publications (source_id, occurred_at)
             SELECT l.id, COALESCE(NULLIF(l.posted_at, ''), l.first_seen_at) FROM work_listings l
             ON CONFLICT (source_id) DO UPDATE SET occurred_at = EXCLUDED.occurred_at
             WHERE work_feed_publications.occurred_at IS NULL`,
        );
        const page = await list(s, { limit: n });
        // A listing inserted by an overlapping ingest after the bulk tracking above but before this page read has no
        // receipt yet. Freeze the exact publication time shown on this first serve BEFORE the withdrawal pass, so the
        // next ingest changing or omitting its date cannot move it, and an expiry racing this read still withdraws.
        if (page.length) {
            await s.db.query(
                `INSERT INTO work_feed_publications (source_id, occurred_at)
                 SELECT t.id, t.occurred_at FROM unnest($1::text[], $2::text[]) AS t(id, occurred_at)
                 ON CONFLICT (source_id) DO UPDATE SET occurred_at = EXCLUDED.occurred_at
                 WHERE work_feed_publications.occurred_at IS NULL`,
                [page.map((it) => it.id), page.map((it) => it.at)],
            );
        }
        const nowMs = typeof s.now === 'function' ? s.now() : Date.now();
        const rows = await s.db.many(WITHDRAWN_SQL, [new Date(nowMs).toISOString(), new Date(nowMs - WITHDRAWN_DAYS * 86_400_000).toISOString()]);
        const withdrawn = (Array.isArray(rows) ? rows : [])
            .map((r) => ({ id: String(r.source_id), type: TYPE }))
            .filter((w) => ID_RE.test(w.id));
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const wkeys = new Set(withdrawn.map((w) => `${w.type}:${w.id}`));
        // Withdrawal wins over the page: an expiry racing the read never leaves the row in both lists.
        const items = page.filter((it) => !wkeys.has(`${it.type}:${it.id}`));
        const served = new Set(items.map((it) => `${it.type}:${it.id}`));
        const restoredRows = await s.db.many(RESTORED_SQL);
        const restored = [];
        for (const row of Array.isArray(restoredRows) ? restoredRows : []) {
            const item = itemOf(row);
            const key = item && `${item.type}:${item.id}`;
            if (item && !served.has(key) && !wkeys.has(key)) restored.push(item);
        }
        const again = [...items, ...restored].map((it) => it.id);
        if (again.length) await s.db.query(SERVED_AGAIN_SQL, [again]);
        return { items, withdrawn, restored: sortItems(restored) };
    });
}

/** HTTP handler for GET /api/v1/feed/public: public items + explicit withdrawals/restored, ETag/304, CORS and 503. */
function createWorkFeedHandler({ s, origin = ORIGIN, site = SITE, siteName = SITE_NAME, log = console } = {}) {
    if (!s || !s.db) throw new TypeError('createWorkFeedHandler: store is required');
    return async function workFeedHandler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        let out;
        try {
            out = await serve(s, { limit });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${site}: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out.withdrawn) ? out.withdrawn : []) {
            if (!w || !ID_RE.test(String(w.id || '')) || w.type !== TYPE) continue;
            const key = `${w.type}:${w.id}`;
            if (wseen.has(key)) continue;
            wseen.add(key);
            withdrawn.push({ id: String(w.id), type: TYPE });
        }
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const seen = new Set();
        const items = [];
        for (const x of Array.isArray(out.items) ? out.items : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            // Withdrawal wins over the page before serialization (and before the ETag is computed).
            if (wseen.has(key) || seen.has(key)) continue;
            seen.add(key);
            items.push(it);
            if (items.length >= limit) break;
        }
        sortItems(items);
        const restored = [];
        const rseen = new Set();
        for (const x of Array.isArray(out.restored) ? out.restored : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (wseen.has(key) || seen.has(key) || rseen.has(key)) continue;
            rseen.add(key);
            restored.push(it);
        }
        sortItems(restored);
        const body = JSON.stringify({ site, site_name: clean(siteName, 40) || site, items, withdrawn, restored });
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        res.set({ 'Cache-Control': 'public, max-age=60', ETag: tag });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        const generated = typeof s.iso === 'function' ? s.iso() : new Date().toISOString();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${generated}"}`);
    };
}

module.exports = { list, serve, itemOf, createWorkFeedHandler, SITE, SITE_NAME, ORIGIN, FEED_PATH, WITHDRAWN_DAYS };
