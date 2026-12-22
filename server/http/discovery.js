'use strict';

/**
 * Crawl artifacts for openvibe.work, built with openvibe-shared/seo: robots.txt, sitemap.xml, llms.txt and
 * llms-full.txt, and the home page's JSON-LD. The public pages are for search engines and AI crawlers; sign-in and
 * the API are not, and neither are a person's saved searches.
 *
 * The sitemap lists the site's own pages plus the newest listings (their links back to the board are what a crawler
 * wants to follow), capped at SITEMAP_JOBS. llms-full.txt describes the site's own pages, not every listing: a
 * crawler wanting the listings has /jobs and the sitemap.
 */
const fs = require('fs');
const path = require('path');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const { asyncRouter } = require('./router');
const store = require('../jobs/store');
const companies = require('../jobs/companies');
const landing = require('../jobs/landing');
const sources = require('../jobs/sources');
const listing = require('../render/listing');

const SITE_NAME = 'OpenVibe.Work';
const DESCRIPTION = 'OpenVibe.Work — Find work on open job boards. Every listing names its source; searchable and free to read, no account needed.';
const DISALLOW = ['/auth/', '/api/', '/saved',
    // Two filters or more, and later pages of a search: endless combinations of the same listings, each naming /jobs as its canonical.
    // Crawlers spent most of 105,000 visits there in nine days. One filter, every listing, company and source stay open.
    '/jobs?*&', '/jobs?cursor=',
];
const SITEMAP_JOBS = 1000;

const PAGE_TEXT = {
    '/': ['OpenVibe.Work home', 'OpenVibe.Work gathers job listings from public job boards, names the source of every one and links back to the original listing. Search is free and needs no account.'],
    '/jobs': ['Jobs', 'Search job listings gathered from Arbeitnow, We Work Remotely, Hacker News "Who is hiring", Remotive and RemoteOK, newest first, filterable by words, workplace, job type and location.'],
    '/jobs/browse': ['Browse jobs', 'Every city, field and type of work with open listings, each a page of its own that stays at one address: /jobs/in/berlin, /jobs/remote, /jobs/field/design, /jobs/type/internship, and two together such as /jobs/in/berlin/design.'],
    '/companies': ['Companies hiring', 'Every company with open listings on the boards OpenVibe.Work reads, most openings first, each with a page of its jobs, where they are and which boards list them.'],
    '/sources': ['Sources', 'The public job boards OpenVibe.Work gathers from, the terms each is used under as applied here, and when each was last read.'],
    '/docs': ['API', 'The OpenVibe.Work API: search the listings, read one with its provenance, list the sources and their terms, keep saved searches.'],
    '/glossary': ['Glossary', 'Every term OpenVibe links to — sites, concepts, products, services and features — from the network registry, each linking to its best page.'],
    '/updates': ['What shipped on OpenVibe.Work', 'This site\'s update log, from the network changelog feed.'],
};

function dayOf(ts) {
    const m = String(ts == null ? '' : ts).match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
}
function siteUpdated() {
    try { return dayOf(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'STATUS.json'), 'utf8')).updated); } catch { return null; }
}

function homeJsonLd(config) {
    const site = String(config.baseUrl).replace(/\/+$/, '');
    return [
        seo.jsonLd.website({ name: SITE_NAME, url: site, description: DESCRIPTION, searchUrl: `${site}/jobs?q={q}` }),
        seo.jsonLd.softwareApp({ name: SITE_NAME, url: site, description: DESCRIPTION, category: 'BusinessApplication', keywords: 'openvibe, jobs, job search, remote jobs' }),
        seo.jsonLd.webPage({ name: SITE_NAME, url: `${site}/`, description: DESCRIPTION, siteUrl: site }),
    ];
}

const publicPages = () => [
    { path: '/', changefreq: 'daily', priority: 1.0 },
    { path: '/jobs', changefreq: 'hourly', priority: 0.9 },
    { path: '/jobs/browse', changefreq: 'daily', priority: 0.9 },
    { path: '/companies', changefreq: 'daily', priority: 0.8 },
    { path: '/sources', changefreq: 'weekly', priority: 0.6 },
    { path: '/docs', changefreq: 'monthly', priority: 0.5 },
    { path: '/glossary', changefreq: 'weekly', priority: 0.6 },
    { path: '/updates', changefreq: 'daily', priority: 0.5 },
];

function createDiscoveryRoutes(ctx) {
    const { config, s } = ctx;
    const r = asyncRouter();
    const site = String(config.baseUrl).replace(/\/+$/, '');
    const abs = (p) => `${site}${p}`;
    const TEXT = cache.htmlHeaders({ maxAge: 3600 });

    r.get('/robots.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', TEXT).send(
            '# openvibe.work: the public pages are for search and AI crawlers; sign-in, the API and saved searches are not.\n'
            + seo.robotsTxt({ sitemaps: [abs('/sitemap.xml')], disallow: DISALLOW })
            + `# Agent manifest: ${abs('/.well-known/agent.json')}\n`);
    });

    // The newest public job listings as RSS, Atom and JSON Feed through openvibe-shared/seo.feedXml.
    const isoOf = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
    const feedUpdatedOf = (items) => items.reduce((max, it) => (it.updated && (!max || it.updated > max) ? it.updated : max), null) || siteUpdated() || '1970-01-01T00:00:00.000Z';
    async function feedItems() {
        const p = await store.search(s, {}, { limit: 50 });
        return p.rows.filter((row) => !row.expired).map((row) => {
            const l = listing.meta(row);
            const url = abs(`/jobs/${row.id}`);
            const source = sources.byId(row.source);
            const where = [listing.placeOf(l), l.remote && !/remote/i.test(String(l.location || '')) ? 'Remote' : '', listing.jobTypeLabel(l.job_type)].filter(Boolean).join(' · ');
            const at = isoOf(l.posted_at) || isoOf(row.first_seen_at) || isoOf(row.fetched_at) || isoOf(row.sort_at);
            return {
                title: listing.fullTitle(l).slice(0, 160),
                link: url,
                guid: url,
                description: [where, listing.plainExcerpt(row).slice(0, 300), source ? `Listing from ${source.name}` : ''].filter(Boolean).join(' — ').slice(0, 500),
                ...(at ? { published: at, updated: at } : {}),
            };
        });
    }
    const sendFeed = async (req, res, format) => {
        const items = await feedItems();
        const xml = seo.feedXml({
            title: 'OpenVibe.Work — new job listings',
            link: abs('/jobs'),
            description: DESCRIPTION,
            language: 'en',
            publisher: { name: SITE_NAME, url: abs('/') },
            updated: feedUpdatedOf(items),
            selfUrl: abs(format === 'rss' ? '/feed.xml' : format === 'atom' ? '/feed.atom' : '/feed.json'),
            items,
        }, { format });
        const etag = `"${require('crypto').createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`;
        res.type(format === 'rss' ? 'application/rss+xml' : format === 'atom' ? 'application/atom+xml' : 'application/feed+json').set('Cache-Control', 'public, max-age=300').set('ETag', etag);
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(xml);
    };
    r.get('/feed.xml', async (req, res) => { await sendFeed(req, res, 'rss'); });
    r.get('/feed.atom', async (req, res) => { await sendFeed(req, res, 'atom'); });
    r.get('/feed.json', async (req, res) => { await sendFeed(req, res, 'json'); });

    const commandLine = () => `## Command line

Public Work JSON and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${abs('/api/v1/jobs?q=engineer&limit=5')}" | jq '.jobs | length'
curl -fsS "${abs('/api/v1/sources')}" | jq '.'
curl -fsS -H "Accept: text/markdown" "${abs('/jobs')}" | head -20
\`\`\`
`;
    r.get('/llms.txt', (_req, res) => {
        const llms = seo.llmsTxt({
            name: SITE_NAME,
            summary: DESCRIPTION,
            // AGT-5: own pages link their Markdown twins (openvibe-shared 4.108.0); ## Optional is what an agent may skip.
            markdown: true,
            base: site,
            details: 'Every page is server-rendered and readable without JavaScript. Listings come from public job boards under their terms: the source is named and the original listing is linked; only a short excerpt is kept here.',
            sections: [
                { title: 'Start here', links: [
                    { title: 'OpenVibe.Work', url: abs('/'), note: 'Find work on open job boards.' },
                    { title: 'Search the listings', url: abs('/jobs'), note: 'Filter by words, workplace, job type and location.' },
                    { title: 'Browse by city, field and type', url: abs('/jobs/browse'), note: 'One address per search: /jobs/in/berlin, /jobs/remote, /jobs/field/design, /jobs/in/berlin/internship.' },
                    { title: 'Where the listings come from', url: abs('/sources'), note: `${sources.SOURCES.map((x) => x.name).join(', ')}, with the terms each is used under.` },
                    { title: 'Glossary', url: abs('/glossary'), note: 'every term OpenVibe links to, from the network registry' },
                ] },
                { title: 'For machines', links: [
                    { title: 'The API', url: abs('/docs'), note: 'GET /api/v1/jobs, /jobs/:id, /sources — public.' },
                    { title: 'The API, live', url: abs('/api/v1/jobs'), note: 'JSON listings with their source and the original URL.' },
                ] },
            ],
            optional: [
                { title: 'What shipped on OpenVibe.Work', url: abs('/updates') },
                { title: 'Feeds', url: abs('/feed.xml'), note: `RSS, Atom at ${abs('/feed.atom')} and JSON Feed at ${abs('/feed.json')}` },
                { title: 'Sitemap', url: abs('/sitemap.xml') },
                { title: 'Full text for language models', url: abs('/llms-full.txt') },
                { title: 'Release metadata (JSON)', url: abs('/release.json') },
                { title: 'OpenVibe.Network', url: 'https://openvibe.network', note: 'accounts, apps and grants' },
                { title: 'OpenVibe.Services', url: 'https://openvibe.services', note: 'apps, keys and capability grants' },
            ],
        });
        const body = llms.includes('\n## Optional\n') ? llms.replace('\n## Optional\n', `\n${commandLine()}\n## Optional\n`) : `${llms}\n${commandLine()}`;
        res.type('text/plain').set('Cache-Control', TEXT).send(body);
    });

    r.get('/.well-known/mcp.json', (_req, res) => {
        res.type('application/json').set('Cache-Control', TEXT).send(JSON.stringify({ name: SITE_NAME, description: DESCRIPTION, url: site, mcpServers: { openvibe: { url: 'https://connect.openvibe.network/mcp', transport: 'streamable-http' } } }));
    });
    r.get('/.well-known/mcp.md', (_req, res) => {
        res.type('text/markdown').set('Cache-Control', TEXT).send(['# OpenVibe.Work and MCP', '', 'Public job listings from open boards are readable at ' + site + '/jobs.', 'OpenVibe Connect exposes MCP over streamable HTTP at https://connect.openvibe.network/mcp.', 'Every public page also has a Markdown twin at the same address plus ".md".'].join('\n'));
    });

    r.get('/llms-full.txt', (_req, res) => {
        const pages = publicPages().map((p) => ({ url: p.path, title: PAGE_TEXT[p.path][0], text: PAGE_TEXT[p.path][1] }));
        res.type('text/plain').set('Cache-Control', TEXT).send(seo.llmsFull({
            site: SITE_NAME,
            summary: 'Every public page of OpenVibe.Work, one paragraph each; the listings themselves are at /jobs.',
            base: site,
            maxBytes: 64 * 1024,
            sections: [{ title: 'Pages', pages }],
        }));
    });

    r.get('/sitemap.xml', async (_req, res) => {
        const lastmod = siteUpdated();
        const urls = publicPages().map((e) => ({ loc: abs(e.path), ...(lastmod ? { lastmod } : {}), changefreq: e.changefreq, priority: e.priority }));
        // A date says when a page last gained a listing (first_seen_at), so a crawler comes back to the ones that changed.
        const seen = (v) => { const day = dayOf(v instanceof Date ? v.toISOString() : v); return day ? { lastmod: day } : {}; };
        // The searches people make, each its own page: cities, fields, types, remote, and two together.
        for (const p of landing.all(await landing.index(s))) urls.push({ loc: abs(p.path), ...seen(p.latest), changefreq: 'daily', priority: 0.7 });
        // Companies with three or more openings (a thinner page is noindex).
        for (const c of (await companies.list(s)).filter((x) => x.count >= 3).slice(0, 2000)) urls.push({ loc: abs(`/companies/${c.slug}`), ...seen(c.latest), changefreq: 'daily', priority: 0.5 });
        // The newest listings, so a crawler reaches each board's own page through ours.
        for (const row of await store.recentIds(s, SITEMAP_JOBS)) urls.push({ loc: abs(`/jobs/${row.id}`), ...seen(row.first_seen_at), changefreq: 'weekly', priority: 0.4 });
        res.type('application/xml').set('Cache-Control', TEXT).send(seo.sitemapXml(urls));
    });

    return r;
}

module.exports = { createDiscoveryRoutes, homeJsonLd, publicPages, DESCRIPTION, SITE_NAME, DISALLOW, PAGE_TEXT };
