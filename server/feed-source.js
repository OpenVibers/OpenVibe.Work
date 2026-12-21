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
 */
const store = require('./jobs/store');
const listing = require('./render/listing');
const { stripHtml } = require('./jobs/text');

const SITE = 'work';
const SITE_NAME = 'Work';
const ORIGIN = 'https://openvibe.work';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const clean = (v, n) => stripHtml(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const isoOf = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

/** One work_listings row → one feed item, or null when it has no usable time or title. */
function itemOf(row) {
    if (!row || !row.id) return null;
    const at = isoOf(row.posted_at) || isoOf(row.first_seen_at);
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
        type: 'job',
        kind: 'work',
        title,
        text,
        url: `${ORIGIN}/jobs/${encodeURIComponent(row.id)}`,
        at,
    };
}

/** The newest live public listings, bounded (the shared source clamps to 1..100 too). */
async function list(s, { limit = DEFAULT_LIMIT } = {}) {
    const asked = Number.parseInt(limit, 10);
    const n = Number.isFinite(asked) ? Math.min(MAX_LIMIT, Math.max(1, asked)) : DEFAULT_LIMIT;
    const rows = await store.listFeed(s, n);
    return rows.map(itemOf).filter(Boolean);
}

module.exports = { list, itemOf, SITE, SITE_NAME, ORIGIN };
