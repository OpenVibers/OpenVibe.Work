'use strict';
/**
 * Companies (server/jobs/companies.js, /companies, /companies/:slug): a company is grouped by its slug, which JS and SQL
 * compute alike (accents folded, every other run of characters one dash); the index lists them by openings and finds
 * one by name; a company's page shows its listings, places and boards, is noindex below three openings, and is a 404
 * once nothing is open; the home, a listing and the sitemap link the pages.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const companies = require('../server/jobs/companies');

(async () => {
    await check('the slug: lower case, accents folded, one dash between words; nothing left means no page', () => {
        assert.strictEqual(companies.slugOf('Skyward Cloud'), 'skyward-cloud');
        assert.strictEqual(companies.slugOf('Müller & Söhne GmbH'), 'muller-sohne-gmbh');
        assert.strictEqual(companies.slugOf('  Straße  AG '), 'strase-ag');
        assert.strictEqual(companies.slugOf('株式会社'), '');
        assert.strictEqual(companies.slugOf('x'.repeat(200)).length, 80);
    });

    const t = await boot();
    try {
        await t.ctx.ingest.runAll();
        const s = t.ctx.s;
        // Two spellings of one company and one with accents, added beside what the stand-in boards gave.
        const now = new Date().toISOString();
        const add = (id, company, title) => s.db.query(`INSERT INTO work_listings (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt, search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
            VALUES ($1, 'remotive', $1, 'https://remotive.com/x', $2, $3, 'Berlin, Germany', true, '', null, null, 'x', lower($2 || ' ' || $3), $4, $4, $4, $4, $4, false)`, [id, title, company, now]);
        await add('job_00000000000000000000000001', 'ACME Widgets', 'Widget Engineer');
        await add('job_00000000000000000000000002', 'Acme Widgets', 'Widget Tester');
        await add('job_00000000000000000000000003', 'acme widgets', 'Widget Lead');
        await add('job_00000000000000000000000004', 'Müller & Söhne GmbH', 'Schreiner');

        await add('job_00000000000000000000000005', 'Canonical_Managed_Posts', 'Feed Engineer');
        await check('feed alias is visible and searchable but location and watch links use the board name', async () => {
            const path = '/companies/canonical-managed-posts';
            for (const q of ['Job-board feed', 'Canonical_Managed_Posts']) {
                const directory = await t.get('/companies?q=' + encodeURIComponent(q));
                assert.ok(directory.text.includes('href="' + path + '"><b>Job-board feed</b>'));
            }
            const page = await t.get(path);
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('<h1>Jobs at Job-board feed</h1>') && page.text.includes('Feed Engineer at Job-board feed'));
            assert.match(page.text, /job-board feed, not a company page/);
            const location = page.text.match(/href="(\/jobs\?q=Canonical_Managed_Posts&amp;location=[^"]+)"/);
            assert.ok(location, 'location filter uses the board spelling');
            const listings = await t.get(location[1].replace(/&amp;/g, '&'));
            assert.strictEqual(listings.status, 200);
            assert.match(listings.text, /Feed Engineer/);
            const href = page.text.match(/href="([^"]+)">Get alerts for Job-board feed</)[1];
            const feed = new URL(new URL(href.replace(/&amp;/g, '&')).searchParams.get('url'));
            assert.strictEqual(feed.searchParams.get('q'), 'canonical_managed_posts');
            const atom = await t.get(feed.pathname + feed.search);
            assert.strictEqual(atom.status, 200);
            assert.match(atom.text, /Feed Engineer/);
        });

        await check('SQL and JS agree on every slug in the table', async () => {
            const rows = await s.db.many(`SELECT company, ${companies.SLUG_SQL} AS slug FROM work_listings`, [companies.FROM, companies.TO]);
            for (const r of rows) assert.strictEqual(r.slug, companies.slugOf(r.company), r.company);
        });

        await check('the company slug is indexed (0008): a page does not fold every listing', async () => {
            const [row] = await s.db.many("SELECT to_regclass('work_listings_company_slug') AS idx");
            assert.strictEqual(String(row.idx), 'work_listings_company_slug');
        });

        await check('the companies index names the job-board feed and warns that it is not a company page', async () => {
            const page = await t.get('/companies?q=Canonical_Managed_Posts');
            assert.match(page.text, /notice warn/);
            assert.match(page.text, /job-board feed, not a company page/);
            assert.match(page.text, /<b>Job-board feed<\/b>/);
            assert.doesNotMatch(page.text, /<b>Canonical_Managed_Posts<\/b>/);
            const feedSearch = await t.get('/companies?q=Job-board%20feed');
            assert.match(feedSearch.text, /<b>Job-board feed<\/b>/);
            const allCompanies = await companies.list(s);
            const companyCount = allCompanies.filter((c) => c.company !== 'Canonical_Managed_Posts').length;
            assert.ok(page.text.includes(`${companyCount} companies have open listings`), 'feed is not counted as a company');
            assert.doesNotMatch(page.text, /"name":"Job-board feed"/, 'feed is not in the JSON-LD company list');
            const bare = await t.get('/companies');
            const blocks = [...bare.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            const list = blocks.find((b) => b['@type'] === 'ItemList');
            assert.ok(list, 'the companies page has an ItemList');
            const names = list.itemListElement.map((x) => x.name);
            assert.ok(names.includes('ACME Widgets'), 'the ItemList names a real company');
            assert.ok(!names.includes('Job-board feed'), 'the ItemList does not count the feed as a company');
        });

        await check('the index: every company by openings, one entry per slug, the most common spelling; found by name', async () => {
            const all = await companies.list(s);
            const acme = all.find((c) => c.slug === 'acme-widgets');
            assert.deepStrictEqual([acme.count, acme.remote], [3, 3], 'three spellings, one company');
            assert.ok(['ACME Widgets', 'Acme Widgets', 'acme widgets'].includes(acme.company));
            assert.deepStrictEqual(all.map((c) => c.count), [...all.map((c) => c.count)].sort((a, b) => b - a), 'most openings first');
            const page = await t.get('/companies');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('href="/companies/acme-widgets"') && page.text.includes('href="/companies/muller-sohne-gmbh"'));
            assert.doesNotMatch(page.text, /noindex/);
            const found = await t.get('/companies?q=m%C3%BCller');
            assert.ok(found.text.includes('/companies/muller-sohne-gmbh') && !found.text.includes('/companies/acme-widgets'));
            assert.match(found.text, /noindex/, 'a search of the index is not indexed');
        });

        await check('a company page: its listings, places and boards; indexed from three openings, a 404 when nothing is open', async () => {
            const acme = await t.get('/companies/acme-widgets');
            assert.strictEqual(acme.status, 200);
            assert.match(acme.text, /<h1>Jobs at (ACME|Acme|acme) Widgets<\/h1>/);
            assert.ok(acme.text.includes('Widget Engineer') && acme.text.includes('Widget Lead'));
            assert.ok(acme.text.includes('Berlin') && acme.text.includes('href="/sources#remotive"'));
            assert.doesNotMatch(acme.text, /noindex/);
            const muller = await t.get('/companies/muller-sohne-gmbh');
            assert.strictEqual(muller.status, 200);
            assert.match(muller.text, /noindex/, 'one opening is too thin to index');
            assert.strictEqual((await t.get('/companies/no-such-company')).status, 404);
            assert.strictEqual((await t.get('/companies/..%2Fetc')).status, 404);
            await s.db.query("UPDATE work_listings SET expired = true WHERE company = 'Müller & Söhne GmbH'");
            assert.strictEqual((await t.get('/companies/muller-sohne-gmbh')).status, 404, 'gone once nothing is open');
        });

        await check('the home, a listing and the sitemap link the company pages', async () => {
            const home = await t.get('/');
            assert.match(home.text, /href="\/companies\/[a-z0-9-]+"/);
            assert.ok(home.text.includes('href="/companies"'));
            const job = await t.get(`/jobs/job_${'0'.repeat(25)}1`);
            assert.strictEqual(job.status, 200);
            assert.ok(job.text.includes('href="/companies/acme-widgets"'), 'a listing links its company');
            const map = await t.get('/sitemap.xml');
            assert.ok(map.text.includes('/companies</loc>') && map.text.includes('/companies/acme-widgets</loc>'));
            assert.ok(!map.text.includes('/companies/muller-sohne-gmbh'));
        });
    } finally {
        await t.close();
    }
    done();
})();
