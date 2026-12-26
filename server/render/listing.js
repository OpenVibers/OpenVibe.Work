'use strict';

/**
 * How a listing is shown, in one place so the list and the detail page cannot drift apart: the fields the board
 * gave, the short excerpt, and the provenance every listing carries — the source named and the original linked.
 *
 * Everything dynamic goes through the `html` tagged template, so a board's text (a title with <script> in it, a
 * company name with quotes) is escaped where it is shown, and a URL is only ever a link when it is the http(s) URL
 * the ingest kept.
 */
const { html, badge } = require('./html');

/**
 * Where a remote job is, without saying Remote again (12-16, UI note #1374: "Social Media Manager:in (gn)" showed Remote as
 * its green chip and again as its place). The chip says remote; the place keeps what is left ("Remote, Germany" → Germany).
 */
function placeOf(l) {
    const loc = String(l.location || '');
    if (!l.remote) return loc;
    return loc.replace(/\bremote\b/ig, '').replace(/\(\s*\)/g, '').replace(/\s*[,;·|\/–—-]\s*(?=[,;·|\/–—-]|$)/g, '').replace(/^[\s,;·|\/–—:-]+|[\s,;·|\/–—:-]+$/g, '').replace(/\s+([,;])/g, '$1').replace(/\s{2,}/g, ' ').trim()
        // "Remote (EU)" leaves the region in its brackets; it is the place now, so it is said plainly ("EU").
        .replace(/^\(([^()]+)\)$/, '$1').trim();
}
const { stripHtml, repairText, clip } = require('../jobs/text');
const jobTypes = require('../jobs/job-types');
const pay = require('../jobs/pay');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A date out of an ISO instant, in plain words; '' when there is none. */
function dateWords(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * The listing's title with its company: "Role at Company". A title the ingest already wrote that way (a one-line
 * board post split by server/jobs/hiring-line.js) is not made to say the company twice, and a title that is only the
 * company is not followed by it either.
 */
function fullTitle(l) {
    const title = String((l && l.title) || '').trim();
    const company = String((l && l.company) || '').trim();
    if (!title) return company;
    if (!company) return title;
    if (title.toLowerCase() === company.toLowerCase()) return title;
    if (title.toLowerCase().endsWith(` at ${company.toLowerCase()}`)) return title;
    return `${title} at ${company}`;
}

const meta = (row) => ({
    id: row.id,
    url: row.url,
    title: repairText(row.title),
    company: repairText(row.company),
    // A board's location can repeat a part ("Berlin, Berlin, Deutschland", "Manchester, Manchester, United Kingdom":
    // 415 of 15,520 listings on 2026-11-02); a part that equals the one before it is said once.
    location: repairText(String(row.location || '')).split(',').map((p) => p.trim()).filter((p, i, a) => p && (i === 0 || p.toLowerCase() !== a[i - 1].toLowerCase())).join(', '),
    remote: !!row.remote,
    tags: String(row.tags || '').split(',').map((t) => repairText(t).trim()).filter(Boolean),
    job_type: repairText(row.job_type || ''),
    salary: repairText(row.salary || ''),
    excerpt: repairText(row.excerpt),
    posted_at: row.posted_at || null,
    source: row.source,
    source_id: row.source_id || '',
    fetched_at: row.fetched_at || null,
    first_seen_at: row.first_seen_at || null,
    last_seen_at: row.last_seen_at || null,
    expired: !!row.expired,
});

/**
 * The salary, quoted from the board's field or the listing's own text, or the plain truth that neither states one: never
 * a guess, never a range we worked out ourselves. When the two give different figures, the listing's own words are shown
 * and the board's figure beside them (server/jobs/pay.js). The same line is on the card and on the listing's own page.
 */
function salaryLine(row, { note = false } = {}) {
    const p = pay.payOf(row);
    if (!p.source) return html`<p class="job-pay muted">Salary not listed by the employer</p>`;
    if (p.source === 'listing_text') {
        const why = p.board ? html`; the board says ${p.board}${p.conflict ? ', which does not match' : ''}` : '';
        return html`<p class="job-pay">Salary: ${p.text} <span class="muted small">(from the listing's text${why})</span></p>`;
    }
    return html`<p class="job-pay">Salary: ${p.text}${note ? html` <span class="muted small">(as the board gives it)</span>` : ''}</p>`;
}

/**
 * A job type in our own words. The boards write "unbefristeter arbeitsvertrag", "Cdi" and "full_time", and a card
 * does not show a board's wording: the nine canonical types (server/jobs/job-types.js) say what the listing is
 * ("Full time, Permanent"). A value that names no type — a seniority, a title, a company's name — is not shown at all:
 * it is dropped, never shown raw.
 */
function jobTypeLabel(value) {
    return jobTypes.labelText(value);
}

/** The source's name, linked to the original listing: the attribution its terms require, in one element. */
function sourceLink(row, source) {
    const name = (source && source.name) || row.source;
    return html`<a class="job-source" href="${row.url}" rel="nofollow noopener external" target="_blank">${name}</a>`;
}

/**
 * The one-line provenance: where it came from, linked back, when the board posted it, and when we first saw it — the
 * board named, so a reader can tell one board's freshness from another's.
 */
function provenance(row, source) {
    const firstSeen = row.first_seen_at ? dateWords(row.first_seen_at) : '';
    return html`<p class="job-provenance"><span class="muted">Listing from</span> ${sourceLink(row, source)}${row.posted_at ? html` <span class="muted">· posted ${dateWords(row.posted_at)}</span>` : ''}${firstSeen ? html` <span class="muted">· first seen ${firstSeen}</span>` : ''}${viewRef(row) ? html` <span class="muted job-views" data-ov-view-count></span>` : ''}</p>`;
}

/**
 * The listing's one name in OpenVibe.Media's view store (openvibe-shared/ov-views.js), the same on every site that
 * shows it: work:job:<id>. A listing the board stopped showing is out of the search and is not counted (''), so its
 * card and its page carry no ref and no number.
 */
function viewRef(row) {
    return row && row.id && !row.expired ? `work:job:${row.id}` : '';
}

/** A company's initial on a tint picked from its name: the same company always gets the same tile. */
function initialTile(company) {
    const name = String(company || '?').trim();
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.codePointAt(0)) % 360;
    return html`<span class="job-logo" style="--h:${h}" aria-hidden="true">${(name[0] || '?').toUpperCase()}</span>`;
}

/** One listing in a list, as a card: who, what and where at a glance, two lines of the excerpt, and the link back. */

/** A source tag that says what a chip beside it already says (12-16, UI note #1423: "Remote" as the green workplace chip
 *  and again as a gray tag): the tag is left out. */
function repeatsChip(tag, l, typeText) {
    const t = String(tag || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!t) return true;
    if (l.remote && /^(?:remote|fully remote|remote first|100 remote|work from home|wfh|home office)$/.test(t)) return true;
    const type = String(typeText || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return !!type && t === type;
}

function listingItem(row, { source }) {
    const l = meta(row);
    const typeText = jobTypeLabel(l.job_type);
    return html`<li class="job-item" id="${l.id}"${viewRef(row) ? html` data-ov-view="${viewRef(row)}"` : ''}>
${initialTile(l.company)}
<div class="job-main">
<h3 class="job-title"><a href="/jobs/${l.id}">${l.title}</a></h3>
<p class="job-meta"><span class="job-company">${l.company}</span>${placeOf(l) ? html`<span class="job-location">${placeOf(l)}</span>` : (l.remote ? '' : html`<span class="job-location">Location not given</span>`)}</p>
<p class="job-chips">${l.remote ? html`<span class="chip chip-ok">Remote</span>` : ''}${typeText ? html`<span class="chip">${typeText}</span>` : ''}${l.tags.filter((t) => !repeatsChip(t, l, typeText)).slice(0, 3).map((t) => html`<span class="chip chip-tag">${t}</span>`)}</p>
${salaryLine(row)}
<p class="job-excerpt">${l.excerpt}</p>
${provenance(row, source)}
</div>
</li>`;
}

/** A list of listings, or a line saying there is nothing to show. */
function listingList(rows, { sourceOf, empty = 'No listings match this search.' } = {}) {
    if (!rows.length) return html`<p class="muted">${empty}</p>`;
    return html`<ul class="job-list">${rows.map((row) => listingItem(row, { source: sourceOf(row) }))}</ul>`;
}

/**
 * schema.org JobPosting for one listing, from the fields the board gave and nothing else: the url is the original
 * listing (never this page), and the description is the excerpt we hold — the full text stays on the board.
 */
function jobPosting(row, { siteUrl }) {
    const l = meta(row);
    const node = {
        '@context': 'https://schema.org',
        '@type': 'JobPosting',
        title: l.title,
        description: l.excerpt,
        url: l.url,
        identifier: { '@type': 'PropertyValue', name: l.source, value: row.source_id || l.id },
        hiringOrganization: { '@type': 'Organization', name: l.company },
        directApply: false,
        publisher: { '@type': 'Organization', name: 'OpenVibe.Work', url: siteUrl },
    };
    if (l.posted_at) node.datePosted = l.posted_at;
    if (jobTypeLabel(l.job_type)) node.employmentType = jobTypeLabel(l.job_type);
    if (l.remote) node.jobLocationType = 'TELECOMMUTE';
    if (l.location) node.jobLocation = { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: l.location } };
    // Only a figure the board's field and the listing's text do not dispute; a disputed one stays off structured data.
    const p = pay.payOf(row);
    if (p.source === 'board') node.baseSalary = { '@type': 'MonetaryAmount', description: repairText(p.text) };
    return node;
}

/** The excerpt as plain text, for the meta description and the API. */
const plainExcerpt = (row) => stripHtml(row.excerpt || '');

/**
 * The pay as plain words for a feed, decided by server/jobs/pay.js as on the card and the listing's page: the board's
 * figure only when the listing's text does not dispute it, else the text's words, marked so, with the board's beside.
 */
function feedPay(row) {
    const p = pay.payOf(row);
    if (!p.source) return '';
    const text = clip(repairText(p.text), 60);
    if (p.source !== 'listing_text') return `Salary: ${text}`;
    const board = p.board ? `; the board says ${clip(repairText(p.board), 60)}${p.conflict ? ', which does not match' : ''}` : '';
    return `Salary: ${text} (from the listing's text${board})`;
}

/**
 * A listing as one plain line for a feed (Network's feed, RSS/Atom/JSON Feed and a search's Atom): where it is, its
 * type, the pay labelled as pay and said as the listing's page says it (never a bare figure), the excerpt, and the
 * board named last.
 * Within `max` the excerpt gives way first, and the board's name always stays: a cut ends in "…" on a whole character.
 */
function feedLine(row, { source, company = false, max = 500 } = {}) {
    const l = meta(row);
    const lead = clip([...[company ? l.company : '', placeOf(l), l.remote ? 'Remote' : '', jobTypeLabel(l.job_type)].map((p) => clip(p, 160)), feedPay(row)]
        .filter(Boolean).join(' · '), Math.floor(max / 2));
    const name = clip((source && source.name) || l.source, 60);
    const tail = name ? `Listing from ${name}` : '';
    const room = max - lead.length - tail.length - 6;
    const text = room >= 20 ? clip(plainExcerpt(row), room) : '';
    return [lead, text, tail].filter(Boolean).join(' — ');
}

module.exports = {
    fullTitle, listingItem, listingList, sourceLink, provenance, jobPosting, dateWords, plainExcerpt, viewRef, feedLine, meta, salaryLine, jobTypeLabel, placeOf };
