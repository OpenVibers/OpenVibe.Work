'use strict';

/**
 * The searches people make, each at its own address (server/jobs/landing.js says which exist and why):
 *
 *   /jobs/browse                           every one of them
 *   /jobs/in/:city, /jobs/in/:city/:what   "Jobs in Berlin", "Internships in Berlin", "Design jobs in Berlin"
 *   /jobs/remote, /jobs/remote/:what       "Remote jobs", "Remote design jobs"
 *   /jobs/type/:type, /jobs/field/:field   "Internships", "Design jobs"
 *
 * Later pages are ?page=2 and name themselves as their canonical, so a crawler reaches the older listings. Mounted
 * before /jobs/:id. Every number is counted from the open listings.
 */

const { html, notice } = require('../render/html');
const listing = require('../render/listing');
const landing = require('../jobs/landing');
const showcase = require('openvibe-shared/showcase');
const seo = require('openvibe-shared/seo');

const n = (v) => Number(v || 0).toLocaleString('en-US');

function mountLanding(r, { s, config, page, signedIn, PUBLIC_CACHE, filterForm, alertHref, sourceOf }) {
    const base = String(config.baseUrl).replace(/\/+$/, '');
    const chips = (links, cls = '') => html`<ul class="home-chips${cls}">${links.map((l) => html`<li><a href="${l.href}">${l.label} <span>${n(l.count)}</span></a></li>`)}</ul>`;
    const group = (g, i) => html`<section class="sc-sec" aria-labelledby="h-near-${i}"><h2 id="h-near-${i}">${g.head}</h2>${chips(g.links)}</section>`;
    const missing = (req, res) => page(req, res, {
        title: 'No such page', crumbs: [{ label: 'Jobs', href: '/jobs' }, { label: 'Not found' }],
        body: html`<h1>No open listings here</h1><p>No open listing is in that place or field right now.</p><p><a class="sc-btn" href="/jobs/browse">Browse every city, field and type</a></p>`,
    }, 404);

    /** "1,811 open listings, 213 of them new this week. 140 are remote and 37 state the pay." */
    const lede = (sel, d) => {
        const more = [!sel.remote && d.remote && d.remote < d.count ? `${n(d.remote)} ${d.remote === 1 ? 'is' : 'are'} remote` : '', d.salaried ? `${n(d.salaried)} state${d.salaried === 1 ? 's' : ''} the pay` : ''].filter(Boolean).join(' and ');
        return `${n(d.count)} open listing${d.count === 1 ? '' : 's'} from ${n(d.companies)} ${d.companies === 1 ? 'company' : 'companies'}${d.week ? `, ${n(d.week)} new this week` : ''}.${more ? ` ${more}.` : ''}`;
    };
    /** The same search in the form, so a reader can narrow it. */
    const filtersFor = (sel) => ({
        q: sel.field ? landing.FIELDS.find((f) => f.slug === sel.field.slug).words[0] : '', remote: sel.remote ? 'true' : '',
        type: sel.type ? sel.type.slug : '', location: sel.place ? sel.place.name : '',
    });

    async function show(req, res, kind, a, b) {
        const ix = await landing.index(s);
        const sel = landing.resolve(ix, kind, a, b);
        if (!sel) return missing(req, res);
        if (sel.redirect) return res.redirect(301, sel.redirect);
        const at = req.query.page === undefined ? 1 : /^[1-9]\d{0,2}$/.test(String(req.query.page)) ? Number(req.query.page) : 0;
        const d = at ? await landing.read(s, sel, { page: at }) : null;
        if (!d || at > d.pages || !d.rows.length) return missing(req, res);
        const url = (k) => (k > 1 ? `${sel.path}?page=${k}` : sel.path);
        const filters = filtersFor(sel);
        // The closest way to narrow it is a row above the list (a phone's list is twelve screens long); the rest is below.
        const [narrow, ...near] = at === 1 ? landing.related(ix, sel) : [];
        const up = sel.place && (sel.type || sel.field) ? { label: sel.place.name, href: `/jobs/in/${sel.place.slug}` } : sel.remote && (sel.type || sel.field) ? { label: 'Remote', href: '/jobs/remote' } : { label: 'Browse', href: '/jobs/browse' };
        const numbers = [...new Set([1, at - 1, at, at + 1, d.pages])].filter((k) => k >= 1 && k <= d.pages).sort((x, y) => x - y);
        const text = lede(sel, d);
        return page(req, res, {
            index: sel.indexed, cache: signedIn(req) ? null : PUBLIC_CACHE, canonical: url(at),
            title: at > 1 ? `${sel.title}, page ${at}` : sel.title,
            description: `${sel.title}: ${text} Each names the job board it came from and links to the original.`.slice(0, 300),
            crumbs: [{ label: 'Jobs', href: '/jobs' }, up, { label: sel.title }],
            styles: [showcase.STYLESHEET], localStyles: ['css/home.css'],
            jsonLd: [
                seo.jsonLd.itemList(sel.title, d.rows.map((row) => ({ name: listing.fullTitle(row), url: `${base}/jobs/${row.id}` })), { url: `${base}${url(at)}` }),
                seo.jsonLd.breadcrumbs ? seo.jsonLd.breadcrumbs([{ name: 'Jobs', url: `${base}/jobs` }, { name: up.label, url: `${base}${up.href}` }, { name: sel.title, url: `${base}${sel.path}` }]) : null,
            ],
            body: html`<h1>${sel.title}${at > 1 ? html` <span class="muted small">page ${at} of ${d.pages}</span>` : ''}</h1>
<p class="lede">${text}</p>
${at === 1 ? filterForm(filters) : ''}
${at === 1 ? html`<p class="job-alert"><a class="sc-btn" href="${alertHref(filters)}">Get alerts for this search</a></p>` : ''}
${narrow ? html`<nav aria-label="${narrow.head}">${chips(narrow.links.slice(0, 12), ' is-row')}</nav>` : ''}
${listing.listingList(d.rows, { sourceOf, empty: 'No open listings.' })}
${d.pages > 1 ? html`<nav class="job-pager" aria-label="Pages">
${at > 1 ? html`<a class="sc-btn" rel="prev" href="${url(at - 1)}">Newer</a>` : ''}
${numbers.map((k, i) => html`${i && k - numbers[i - 1] > 1 ? html`<span class="muted">…</span>` : ''}${k === at ? html`<span class="sc-btn" aria-current="page">${k}</span>` : html`<a class="sc-btn" href="${url(k)}">${k}</a>`}`)}
${at < d.pages ? html`<a class="sc-btn sc-primary" rel="next" href="${url(at + 1)}">Older</a>` : ''}
</nav>` : ''}
${d.hiring.length > 1 ? html`<section class="sc-sec" aria-labelledby="h-who"><h2 id="h-who">Who is hiring</h2>${chips(d.hiring.filter((c) => c.slug).map((c) => ({ href: `/companies/${c.slug}`, label: c.company, count: c.count })))}</section>` : ''}
${near.map(group)}
<p class="muted small">Each listing is a short excerpt that links to its board, where you apply. <a href="/jobs/browse">Every city, field and type</a> · <a href="/sources">Where the listings come from</a></p>`,
        });
    }

    r.get('/jobs/browse', async (req, res) => {
        const ix = await landing.index(s);
        const groups = [
            { head: 'By field', links: landing.fieldsOf(ix).map((e) => ({ href: `/jobs/field/${e.slug}`, label: e.label, count: e.count })) },
            { head: 'By type', links: landing.typesOf(ix).map((e) => ({ href: `/jobs/type/${e.slug}`, label: e.label, count: e.count })) },
            { head: 'Remote', links: ix.remote.count >= landing.MIN_ONE ? [{ href: '/jobs/remote', label: 'Every remote job', count: ix.remote.count }, ...((landing.related(ix, landing.resolve(ix, 'remote')).find((g) => /field/.test(g.head)) || { links: [] }).links)] : [] },
            { head: 'By city', links: landing.placesOf(ix, 400).map((e) => ({ href: `/jobs/in/${e.slug}`, label: e.name, count: e.count })) },
        ].filter((g) => g.links.length);
        page(req, res, {
            index: groups.length > 0, cache: signedIn(req) ? null : PUBLIC_CACHE,
            title: 'Browse jobs by city, field and type',
            description: `${n(ix.total)} open listings from public job boards by city, field and type of work, remote ones included, each linking to the original.`,
            crumbs: [{ label: 'Jobs', href: '/jobs' }, { label: 'Browse' }],
            styles: [showcase.STYLESHEET], localStyles: ['css/home.css'],
            jsonLd: [seo.jsonLd.itemList('Jobs by field, type and city', groups.flatMap((g) => g.links).slice(0, 100).map((l) => ({ name: l.label, url: `${base}${l.href}` })), { url: `${base}/jobs/browse` })],
            body: html`<h1>Browse jobs</h1>
<p class="lede">${n(ix.total)} open listings, by what the work is and where.</p>
${groups.length ? groups.map(group) : notice('No open listings yet.', 'warn')}
<p class="muted small">Counted from the open listings; a listing can be in more than one. <a href="/companies">Companies hiring</a> · <a href="/jobs">Search everything</a></p>`,
        });
    });
    r.get('/jobs/remote', (req, res) => show(req, res, 'remote'));
    r.get('/jobs/remote/:what', (req, res) => show(req, res, 'remote', req.params.what));
    r.get('/jobs/in/:place', (req, res) => show(req, res, 'in', req.params.place));
    r.get('/jobs/in/:place/:what', (req, res) => show(req, res, 'in', req.params.place, req.params.what));
    r.get('/jobs/type/:type', (req, res) => show(req, res, 'type', req.params.type));
    r.get('/jobs/field/:field', (req, res) => show(req, res, 'field', req.params.field));
}

module.exports = { mountLanding };
