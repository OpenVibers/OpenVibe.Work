'use strict';

/**
 * The listings, the searches a person saved and what each source's last fetch did (migrations/0002_listings.sql).
 * Every function takes the store (server/db.js createStore) first, as everywhere else in this service.
 *
 * A listing is never restated: the row holds the board's own fields, a short excerpt and the original URL. Search is
 * a plain case-insensitive substring over one lowercased column — a job board of this size does not need a text
 * index, and the LIKE pattern is a bound parameter, never built from what a caller typed.
 */
const crypto = require('crypto');
const places = require('./places');
const jobTypes = require('./job-types');
const pay = require('./pay');
const { figures } = require('./kept-figures');

const PAGE_SIZE = 30;
const MAX_PAGE = 100;

// A search page runs three scans of work_listings (21k rows / 23 ms each on 2026-11-08): the exact match count,
// the remote facet and the job-type facet. Readers repeat the same filters (a crawler walking the catalogue), so
// the two answers are kept for 30 s in production. Every call counts elsewhere, so a test reads its own writes.
const COUNTS_MS = Math.max(0, Number(process.env.WORK_COUNTS_CACHE_MS || (process.env.NODE_ENV === 'production' ? 30_000 : 0)) || 0);
const keptCounts = new Map();
/** One read per key per window, shared by callers at the same moment; a failed read is not kept. */
function kept(key, read, keepMs = COUNTS_MS, now = Date.now) {
    if (!(keepMs > 0)) return Promise.resolve().then(read);
    const t = now();
    const hit = keptCounts.get(key);
    if (hit && (hit.pending || t - hit.at < keepMs)) return hit.pending || Promise.resolve(hit.value);
    const pending = Promise.resolve().then(read);
    keptCounts.set(key, { at: t, pending });
    if (keptCounts.size > 500) {
        for (const [k, v] of keptCounts) if (!v.pending) keptCounts.delete(k);
        if (keptCounts.size > 500) keptCounts.clear();
    }
    return pending.then((value) => {
        const hold = keptCounts.get(key);
        if (hold && hold.pending === pending) keptCounts.set(key, { at: t, value });
        return value;
    }, (err) => {
        const hold = keptCounts.get(key);
        if (hold && hold.pending === pending) keptCounts.delete(key);
        throw err;
    });
}

// ── ids ─────────────────────────────────────────────────────
// A listing's id is derived from (source, source_id), so the same listing keeps the same URL on this site however
// often the board is re-read, and two sources can never collide. 26 base32 characters, the shape of a ULID.
const B32 = '0123456789abcdefghjkmnpqrstvwxyz';
function idOf(source, sourceId) {
    const digest = crypto.createHash('sha256').update(`${source}:${sourceId}`).digest();
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of digest) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5 && out.length < 26) {
            out += B32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
        if (out.length >= 26) break;
    }
    return `job_${out}`;
}
const LISTING_ID = /^job_[0-9abcdefghjkmnpqrstvwxyz]{26}$/;

// ── search ──────────────────────────────────────────────────
const lower = (s) => String(s == null ? '' : s).trim().toLowerCase().slice(0, 120);
/** A LIKE pattern that matches the term literally: % and _ a caller typed are characters, not wildcards. */
const like = (term) => `%${term.replace(/[\\%_]/g, '\\$&')}%`;

/** The four filters a search takes, from anything (a query string, an API call, a saved search row). */
function filtersOf(input = {}) {
    const remote = String((input.remote == null ? '' : input.remote)).toLowerCase();
    return {
        // A search comes from a query string (`q`), an API body or a saved search row (`query`).
        q: lower(input.q == null ? input.query : input.q),
        remote: remote === 'true' || remote === 'yes' || remote === '1' ? 'true' : remote === 'false' || remote === 'no' || remote === '0' ? 'false' : '',
        type: lower(input.type),
        location: lower(input.location),
    };
}

const num = (v) => (v == null ? 0 : Number(v));
const parseTags = (s) => String(s || '').split(',').map((t) => t.trim()).filter(Boolean);

/** A row → the listing as the pages and the API see it. `url` is always the board's own. */
function toWire(row, { source } = {}) {
    return {
        id: row.id,
        source: row.source,
        source_name: (source && source.name) || row.source,
        source_url: (source && source.homepage) || null,
        url: row.url,
        title: row.title,
        company: row.company,
        location: row.location || null,
        remote: !!row.remote,
        tags: parseTags(row.tags),
        job_type: row.job_type || null,
        // The board's own words, and the nine canonical types they name: both, so the API speaks the same language
        // as the facet without losing what the board actually said.
        job_types: jobTypes.mapTypes(row.job_type),
        job_type_label: jobTypes.labelText(row.job_type) || null,
        salary: row.salary || null,
        // `salary` is the board's field as it came. `pay` is what the pages show: its text, whether it is quoted from the
        // board's field or the listing's own text (null: neither states one), and the board's figure when they differ.
        pay: pay.payWire(row),
        excerpt: row.excerpt,
        posted_at: row.posted_at || null,
        fetched_at: row.fetched_at,
        first_seen_at: row.first_seen_at,
        attribution: (source && source.attribution) || null,
    };
}

// The filters a caller set, as bound parameters — never string-built. Everything is a LIKE on a lowercased column,
// and the term's own % and _ are literal characters. The location is a LIKE over every spelling of the place
// (server/jobs/places.js: "munich" also finds "München"), an empty array for none.
const PARAM = {
    q: (n) => `($${n} = '' OR search_text LIKE $${n} ESCAPE '\\')`,
    remote: (n) => `($${n} = '' OR remote = ($${n} = 'true'))`,
    location: (n) => `(cardinality($${n}::text[]) = 0 OR lower(coalesce(location, '')) LIKE ANY ($${n}::text[]))`,
};
const valueOf = { q: (f) => (f.q ? like(f.q) : ''), remote: (f) => f.remote, location: (f) => places.patternsOf(f.location) };

/**
 * The filters as SQL and bound parameters. The type is the awkward one, and it is the reason this table exists: when
 * the reader picked one of the nine canonical types, the listings are the ones whose own words name that type —
 * the very patterns the facet counts with (server/jobs/job-types.js), so a chip and the link it carries can never
 * disagree — and when they typed a board's own words, it is the plain text search of before. Nothing is built from
 * what a caller typed: the patterns are ours and the words are bound parameters.
 */
function filterSql(f, start = 1) {
    const args = [];
    const push = (v) => { args.push(v); return start + args.length - 1; };
    const qn = push(valueOf.q(f));
    const rn = push(valueOf.remote(f));
    const key = jobTypes.canonicalKey(f.type);
    const kn = push(key || '');
    const pn = push(key ? jobTypes.patternsOf(key) : []);
    const sn = push(!key && f.type ? like(f.type) : '');
    const ln = push(valueOf.location(f));
    const sql = [
        PARAM.q(qn),
        PARAM.remote(rn),
        `(($${kn} = '' AND $${sn} = '') OR ($${kn} <> '' AND lower(coalesce(job_type, '')) ~ ANY ($${pn}::text[])) OR ($${sn} <> '' AND lower(coalesce(job_type, '')) LIKE $${sn} ESCAPE '\\'))`,
        PARAM.location(ln),
    ].join(' AND ');
    return { sql, args };
}

/**
 * One page of listings, newest first, plus the facets for the current scope. The cursor is the position of the last
 * row (sort_at, id); a page is the rows strictly after it, so a listing that arrives mid-scroll does not shift it.
 */
async function search(s, filters, { limit = PAGE_SIZE, cursor = null } = {}) {
    const f = filtersOf(filters);
    const n = Math.min(MAX_PAGE, Math.max(1, Number(limit) || PAGE_SIZE));
    const { sql, args } = filterSql(f);
    const where = ['expired = false', sql];
    const scope = where.join(' AND ');
    // How many listings the reader's filters actually match, counted exactly rather than inferred from the page.
    const key = `${f.q}|${f.remote}|${f.type}|${f.location}`;
    const matches = Number(await kept(`matches|${key}`, () => s.db.value(`SELECT count(*) AS n FROM work_listings WHERE ${scope}`, args)));
    const at = cursor && cursor.sort_at && cursor.id ? cursor : null;
    if (at) {
        args.push(at.sort_at, at.id);
        where.push(`(sort_at, id) < ($${args.length - 1}, $${args.length})`);
    }
    const rows = await s.db.many(
        `SELECT * FROM work_listings WHERE ${where.join(' AND ')} ORDER BY sort_at DESC, id DESC LIMIT ${n + 1}`, args);
    const pageRows = rows.slice(0, n);
    const last = pageRows[pageRows.length - 1];
    return {
        rows: pageRows,
        next: rows.length > n && last ? { sort_at: last.sort_at, id: last.id } : null,
        // The facets exclude the type and remote filters, so their key is only the text and place in force.
        facets: { matches, ...(await kept(`facets|${f.q}|${f.location}`, () => facets(s, f))) },
    };
}

/**
 * The counts the filter bar shows: how many are remote and not, and the job types present, for the text and location
 * in force. The remote and type filters are deliberately left out of their own facet — applied, they would show only
 * the answer the reader already chose.
 */
async function facets(s, f) {
    const args = [valueOf.q(f), valueOf.location(f)];
    const scope = `expired = false AND ${PARAM.q(1)} AND ${PARAM.location(2)}`;
    const remoteRows = await s.db.many(`SELECT remote, count(*) AS n FROM work_listings WHERE ${scope} GROUP BY remote`, args);
    // The type facet counts the canonical types, not the boards' own strings: a listing that says "Permanent, Full
    // time" counts under both, and a chip never shows a board's wording (server/jobs/job-types.js). The rows are read
    // as the distinct wordings they are — a few hundred at most — and each is mapped, so the count is the count.
    const typeRows = await s.db.many(
        `SELECT lower(coalesce(job_type, '')) AS t, count(*) AS n FROM work_listings
         WHERE ${scope} AND coalesce(job_type, '') <> ''
         GROUP BY 1 ORDER BY n DESC, t ASC`, args);
    const counts = new Map();
    for (const row of typeRows) {
        for (const key of jobTypes.mapTypes(row.t)) counts.set(key, (counts.get(key) || 0) + num(row.n));
    }
    const type = jobTypes.KEYS.filter((key) => counts.has(key))
        .map((key) => ({ type: key, label: jobTypes.label(key), count: counts.get(key) }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
    const remote = { true: 0, false: 0 };
    for (const r of remoteRows) remote[r.remote ? 'true' : 'false'] = num(r.n);
    // `scope` counts the words and the location only — the population each facet below divides up.
    return { remote, type, scope: remote.true + remote.false };
}

/**
 * One listing. A live one by default; with `includeExpired` the row is read even when the board stopped showing it,
 * so the page can say that it is gone and when we last saw it, instead of pretending the row never existed.
 */
const getListing = (s, id, { includeExpired = false } = {}) => (LISTING_ID.test(String(id))
    ? s.db.maybe(`SELECT * FROM work_listings WHERE id = $1${includeExpired ? '' : ' AND expired = false'}`, [id])
    : Promise.resolve(null));

// Words of a job title that say how senior or how it is worked, not what the job is.
const TITLE_NOISE = new Set(['senior', 'junior', 'lead', 'staff', 'principal', 'remote', 'hybrid', 'onsite', 'intern', 'internship', 'with', 'and', 'for', 'the', 'from',
    'full', 'part', 'time', 'contract', 'freelance', 'mid', 'level', 'head', 'chief', 'global', 'regional', 'm/f/d', 'w/m/d', 'm/w/d']);
const titleWords = (title) => [...new Set(lower(title).split(/[^\p{L}\p{N}+#./-]+/u).filter((w) => w.length > 2 && !TITLE_NOISE.has(w) && !/^\d+$/.test(w)))].slice(0, 4);

/**
 * Open listings close to one that ended: the same company, or the same words in the title; the closest first, then the newest.
 * A link to an ended job is followed from search engines and old posts for weeks, and that page led nowhere (2026-12-06).
 */
async function similarListings(s, row, limit = 6) {
    const words = titleWords(row.title).map(like);
    const company = lower(row.company);
    if (!words.length && !company) return [];
    return s.db.many(
        `SELECT * FROM (
            SELECT w.*, (CASE WHEN $2 <> '' AND lower(w.company) = $2 THEN 2 ELSE 0 END)
                   + (SELECT count(*) FROM unnest($3::text[]) AS t(p) WHERE lower(w.title) LIKE t.p) AS closeness
              FROM work_listings w
             WHERE w.expired = false AND w.id <> $1 AND (($2 <> '' AND lower(w.company) = $2) OR lower(w.title) LIKE ANY ($3::text[]))
         ) near ORDER BY closeness DESC, sort_at DESC, id DESC LIMIT $4`,
        [row.id, company, words, Math.min(12, Math.max(1, Number(limit) || 6))]);
}

/**
 * Our own disclosure rate, measured from the rows we fetched: of the last `sample` listings, how many carried a
 * salary. The sample size is configuration (WORK_DISCLOSURE_SAMPLE); both counts are the database's own.
 */
async function disclosureRate(s, { sample = 100 } = {}) {
    const n = Math.min(1000, Math.max(1, Number(sample) || 100));
    const row = await s.db.maybe(
        `SELECT count(*) AS n, count(*) FILTER (WHERE coalesce(salary, '') <> '') AS salaried
         FROM (SELECT salary FROM work_listings ORDER BY fetched_at DESC, id DESC LIMIT $1) t`, [n]);
    return { sample: n, total: num(row && row.n), salaried: num(row && row.salaried) };
}

/** How many live listings each source has, and when one was last seen — the home page's provenance line. */
async function countsBySource(s, { kept = false, ttlMs, now = Date.now } = {}) {
    const read = async () => {
        const rows = await s.db.many(
            `SELECT source, count(*) AS n, max(last_seen_at) AS last_seen_at
             FROM work_listings WHERE expired = false GROUP BY source`);
        const out = new Map(rows.map((r) => [r.source, { count: num(r.n), last_seen_at: r.last_seen_at }]));
        return out;
    };
    return kept ? figures(s, 'home:sources', read, { ttlMs, now }) : read();
}

/** The newest live listings; `remote: true` is the remote-only selection the home page shows. */
const listRecent = (s, limit = 5, { remote = false } = {}) => s.db.many(
    `SELECT * FROM work_listings WHERE expired = false${remote ? ' AND remote = true' : ''} ORDER BY sort_at DESC, id DESC LIMIT $1`,
    [Math.min(50, Math.max(1, limit))]);

/** The newest live listings for the network feed source (server/feed-source.js), in /api/v1/jobs order, capped at 100. */
const listFeed = (s, limit = 50) => s.db.many(
    `SELECT l.id, l.source, l.title, l.company, l.location, l.remote, l.job_type, l.salary, l.excerpt,
            l.posted_at, l.first_seen_at, p.occurred_at AS feed_occurred_at
       FROM work_listings l
       LEFT JOIN work_feed_publications p ON p.source_id = l.id
      WHERE l.expired = false AND p.live = true ORDER BY p.occurred_at DESC, p.source_id DESC LIMIT $1`,
    [Math.min(100, Math.max(1, Number(limit) || 50))]);

/**
 * What the home page shows about the whole board, from the live listings only: how many, how many are remote, how
 * many companies, how many arrived in the last day and week, the tags most listings carry, the places most listings
 * name and the companies with the most listings. Held for three minutes per production store; a stale value answers
 * at once while one refresh runs. A place's count uses the same LIKE the location filter applies.
 */
const NOT_A_PLACE = /^(remote|remote job|anywhere|worldwide|hybrid|global|europe|emea|usa|united states|united kingdom|germany|france|uk)$/i;
async function homeSummary(s, { now = Date.now(), tags = 12, places: placeCount = 12, companies = 12, ttlMs, clock = Date.now } = {}) {
    return figures(s, `home:${tags}:${placeCount}:${companies}`, async () => {
        const iso = (ms) => new Date(ms).toISOString();
        const totals = await s.db.maybe(
            `SELECT count(*) AS total, count(*) FILTER (WHERE remote) AS remote, count(DISTINCT lower(company)) AS companies,
                    count(*) FILTER (WHERE first_seen_at > $1) AS day, count(*) FILTER (WHERE first_seen_at > $2) AS week,
                    count(*) FILTER (WHERE coalesce(salary, '') <> '') AS salaried
               FROM work_listings WHERE expired = false`, [iso(now - 86400e3), iso(now - 7 * 86400e3)]);
        const tagRows = await s.db.many(
            `SELECT t, count(*) AS n FROM (SELECT lower(trim(unnest(string_to_array(tags, ',')))) AS t FROM work_listings WHERE expired = false) x
              WHERE length(t) >= 3 AND t <> 'remote' GROUP BY t ORDER BY n DESC, t ASC LIMIT $1`, [tags]);
        const placeGroups = (await s.db.many(
            `SELECT trim(split_part(location, ',', 1)) AS p, count(*) AS n FROM work_listings
              WHERE expired = false AND coalesce(location, '') <> '' GROUP BY 1 ORDER BY n DESC, p ASC LIMIT $1`, [placeCount * 4]))
            .filter((r) => r.p && r.p.length >= 3 && r.p.length <= 40 && !NOT_A_PLACE.test(r.p) && !/remote|home ?office/i.test(r.p));
        // One city once, however the boards spell it, counted with the patterns its link's search applies.
        const placeNames = places.mergePlaces(placeGroups).map((r) => r.place).slice(0, placeCount);
        const placeRows = [];
        for (const p of placeNames) {
            placeRows.push({ place: p, count: num(await s.db.value(`SELECT count(*) AS n FROM work_listings WHERE expired = false AND ${PARAM.location(1)}`, [places.patternsOf(p)])) });
        }
        placeRows.sort((a, b) => b.count - a.count || a.place.localeCompare(b.place));
        const companyRows = await s.db.many(
            `SELECT mode() WITHIN GROUP (ORDER BY company) AS company, count(*) AS n FROM work_listings
              WHERE expired = false GROUP BY lower(company) ORDER BY n DESC, 1 ASC LIMIT $1`, [companies]);
        const value = {
            total: num(totals && totals.total), remote: num(totals && totals.remote), companies: num(totals && totals.companies),
            day: num(totals && totals.day), week: num(totals && totals.week), salaried: num(totals && totals.salaried),
            tags: tagRows.map((r) => ({ tag: r.t, count: num(r.n) })),
            places: placeRows,
            hiring: companyRows.map((r) => ({ company: r.company, count: num(r.n) })),
        };
        return value;
    }, { ttlMs, now: clock });
}

/** The newest live listings that state a salary (the board's own words). */
const listSalaried = (s, limit = 4) => s.db.many(
    `SELECT * FROM work_listings WHERE expired = false AND coalesce(salary, '') <> '' ORDER BY sort_at DESC, id DESC LIMIT $1`,
    [Math.min(20, Math.max(1, limit))]);

/** The ids of the newest live listings, for the sitemap: its own cap, so a big board cannot bloat the file. */
const recentIds = (s, limit = 1000) => s.db.many(
    `SELECT id, first_seen_at FROM work_listings WHERE expired = false ORDER BY sort_at DESC, id DESC LIMIT $1`, [Math.min(1000, Math.max(1, limit))]);



// ── ingest writes ───────────────────────────────────────────
/**
 * Upsert one source's listings. A listing the board still shows is updated in place and its last_seen_at moves; one
 * that reappears after expiring comes back (expired = false). Returns { seen, added, updated, addedIds }.
 */
/** One listing in, through `q` (the database or a transaction). → true when it is new. */
async function upsertListing(q, row, fetchedAt) {
    const out = await q.maybe(
        `INSERT INTO work_listings (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt, search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired, title_rule)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16, $16, false, $17)
         ON CONFLICT (source, source_id) DO UPDATE SET
             url = EXCLUDED.url, title = EXCLUDED.title, company = EXCLUDED.company, location = EXCLUDED.location,
             remote = EXCLUDED.remote, tags = EXCLUDED.tags, job_type = EXCLUDED.job_type, salary = EXCLUDED.salary,
             excerpt = EXCLUDED.excerpt, search_text = EXCLUDED.search_text, posted_at = EXCLUDED.posted_at,
             sort_at = EXCLUDED.sort_at, fetched_at = EXCLUDED.fetched_at, last_seen_at = EXCLUDED.last_seen_at,
             expired = false, title_rule = EXCLUDED.title_rule
         RETURNING (xmax = 0) AS inserted`,
        [row.id, row.source, row.source_id, row.url, row.title, row.company, row.location, row.remote, row.tags, row.job_type, row.salary, row.excerpt, row.search_text, row.posted_at, row.sort_at, fetchedAt, row.title_rule || null]);
    return Boolean(out && out.inserted);
}

async function upsertListings(s, rows, { sourceId, fetchedAt }) {
    let added = 0;
    let updated = 0;
    const addedIds = [];
    await s.tx(async () => {
        for (const row of rows) {
            if (await upsertListing(s.db, row, fetchedAt)) { added++; addedIds.push(row.id); } else updated++;
        }
    });
    return { seen: rows.length, added, updated, addedIds };
}

/** A listing its source says is gone (Sources retired or removed it): expired like one a board stopped showing. */
const expireListing = (q, source, sourceId) => q.exec(
    'UPDATE work_listings SET expired = true WHERE source = $1 AND source_id = $2 AND expired = false', [source, String(sourceId)]);

/** How many live listings a source has (its fetch record's count when Sources feeds it). */
async function liveCount(s, source) {
    const r = await s.db.maybe('SELECT count(*)::int AS n FROM work_listings WHERE source = $1 AND expired = false', [source]);
    return r ? r.n : 0;
}

/** A source's fetch record: started now, finished when it finished, with what happened. */
const beginFetch = (s, sourceId, startedAt) => s.db.query(
    `INSERT INTO work_source_fetches (source, started_at, finished_at, ok, listings, error) VALUES ($1, $2, NULL, false, 0, NULL)
     ON CONFLICT (source) DO UPDATE SET started_at = EXCLUDED.started_at, finished_at = NULL, ok = false, listings = 0, error = NULL`,
    [sourceId, startedAt]);

const finishFetch = (s, sourceId, { ok, listings, error, finishedAt }) => s.db.query(
    `UPDATE work_source_fetches SET finished_at = $2, ok = $3,
            last_ok_at = CASE WHEN $3 THEN $2 ELSE last_ok_at END,
            listings = $4, error = $5 WHERE source = $1`,
    [sourceId, finishedAt, ok, listings, error ? String(error).slice(0, 300) : null]);

async function sourceFetches(s) {
    const rows = await s.db.many('SELECT * FROM work_source_fetches');
    return new Map(rows.map((r) => [r.source, r]));
}

/**
 * Listings the boards stopped showing go. A listing not seen for `days` is expired rather than deleted: the row keeps
 * its history, the search and the pages stop offering it, and a board that shows it again brings it back. Sources
 * named in `except` are left alone: OpenVibe.Sources feeds them and says itself when a listing is gone.
 */
async function expire(s, days, now, { except = [] } = {}) {
    const cutoff = new Date(now - days * 86_400_000).toISOString();
    return s.db.exec('UPDATE work_listings SET expired = true WHERE expired = false AND last_seen_at < $1 AND NOT (source = ANY($2::text[]))', [cutoff, except]);
}

// ── saved searches ──────────────────────────────────────────
const SAVED_ID = /^ssc_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_SAVED = 50;

const listSaved = (s, subject) => s.db.many('SELECT * FROM work_saved_searches WHERE subject = $1 ORDER BY created_at DESC, id DESC', [subject]);

function toSavedWire(row, { newCount = 0 } = {}) {
    const query = queryOf(row);
    return {
        id: row.id,
        query: row.query || '',
        filters: { remote: row.remote || '', type: row.type || '', location: row.location || '' },
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
        new_count: Number(newCount) || 0,
        // Where to run it again: the person's own search, reproducible from the saved row alone.
        search_path: `/jobs${query ? `?${query}` : ''}`,
    };
}

async function createSaved(s, subject, filters, { id, now }) {
    const f = filtersOf(filters);
    const count = await s.db.value('SELECT count(*) AS n FROM work_saved_searches WHERE subject = $1', [subject]);
    if (Number(count) >= MAX_SAVED) return { error: 'too_many' };
    const row = await s.db.maybe(
        `INSERT INTO work_saved_searches (id, subject, query, remote, type, location, created_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING *`,
        [id, subject, f.q, f.remote, f.type, f.location, now]);
    return { row };
}

const getSaved = (s, subject, id) => (SAVED_ID.test(String(id)) ? s.db.maybe('SELECT * FROM work_saved_searches WHERE id = $1 AND subject = $2', [id, subject]) : Promise.resolve(null));
const deleteSaved = (s, subject, id) => (SAVED_ID.test(String(id)) ? s.db.exec('DELETE FROM work_saved_searches WHERE id = $1 AND subject = $2', [id, subject]) : Promise.resolve(0));

/** The count of listings that first appeared after the saved search was last looked at. */
async function newCount(s, row) {
    const f = filtersOf(row);
    const { sql, args } = filterSql(f, 2);
    return Number(await s.db.value(
        `SELECT count(*) AS n FROM work_listings WHERE expired = false AND first_seen_at > $1 AND ${sql}`,
        [row.last_seen_at, ...args]));
}

/** Mark a saved search as looked at (the moment its count stops being "new"). */
const touchSaved = (s, subject, id, at) => s.db.query('UPDATE work_saved_searches SET last_seen_at = $3 WHERE id = $1 AND subject = $2', [id, subject, at]);

/** The query string a saved search runs, for the "run it again" link and the API's search_url. */
function queryOf(row) {
    const params = new URLSearchParams();
    if (row.query) params.set('q', row.query);
    if (row.remote) params.set('remote', row.remote);
    if (row.type) params.set('type', row.type);
    if (row.location) params.set('location', row.location);
    return params.toString();
}

// ── the cursor ──────────────────────────────────────────────
const encodeCursor = (c) => (c ? Buffer.from(JSON.stringify([c.sort_at, c.id]), 'utf8').toString('base64url') : null);
function decodeCursor(v) {
    if (typeof v !== 'string' || !v || v.length > 200) return null;
    try {
        const [at, id] = JSON.parse(Buffer.from(v, 'base64url').toString('utf8'));
        // Both parts go into a SQL comparison; only the two shapes this service writes are accepted.
        if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(at) || !LISTING_ID.test(String(id))) return null;
        return { sort_at: at, id: String(id) };
    } catch { return null; }
}

module.exports = {
    search, facets, similarListings, getListing, disclosureRate, countsBySource, listRecent, listFeed, listSalaried, homeSummary, recentIds, upsertListing, upsertListings, expireListing, liveCount,
    beginFetch, finishFetch, sourceFetches, expire, listSaved, createSaved, getSaved, deleteSaved, newCount, touchSaved, toWire, toSavedWire, filtersOf,
    idOf, encodeCursor, decodeCursor, PAGE_SIZE, MAX_PAGE, MAX_SAVED, LISTING_ID, COUNTS_MS, kept,
};
