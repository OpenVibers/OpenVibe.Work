'use strict';
/**
 * The listings as a reader and as a crawler meet them: the search and its filters and facets, the cursor, one listing
 * with its provenance and its JSON-LD, the escaping of a hostile title, and the discovery files that carry the
 * listings (sitemap) and the sources (llms.txt).
 *
 * The listings come from the stand-in boards through the real ingest, so what is searched is what was really stored.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const ldBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]))
    // A script's nodes, each with the @context it is read in: its own, or that of the @graph it sits in.
    .flatMap((b) => (Array.isArray(b['@graph']) ? b['@graph'].map((n) => ({ '@context': b['@context'], ...n })) : [b]));
const first = async (t, path) => (await t.get(path)).json();

(async () => {
    const t = await boot();
    try {
        // A listing with a city and a hostile title, so the home's city list and the escaping are exercised.
        t.boards.add('remotive', {
            id: 1900970, url: 'https://remotive.com/remote-jobs/software-dev/frontend-engineer-1900970',
            title: 'Frontend Engineer <script>alert("xss")</script>', company_name: 'Helles Werk',
            category: 'Software Development', tags: ['typescript', 'css'], job_type: 'permanent, full_time',
            publication_date: '2026-10-03T09:00:00', candidate_required_location: 'Berlin, Germany', salary: '',
            description: '<div>Build the design system.<script>window.__pwned = true</script></div><div>TypeScript, CSS.</div>',
        });
        await t.ctx.ingest.runAll();

        await check('search: text matches the title, the company and the tags; results are newest first', async () => {
            const byTitle = await first(t, '/api/v1/jobs?q=platform');
            assert.deepStrictEqual(byTitle.jobs.map((j) => j.title), ['Platform Engineer']);
            const byCompany = await first(t, '/api/v1/jobs?q=Meridian');
            assert.deepStrictEqual(byCompany.jobs.map((j) => j.company), ['Meridian Rail']);
            // The term is found in a tag and in the excerpt.
            const byTag = await first(t, '/api/v1/jobs?q=terraform');
            assert.deepStrictEqual(byTag.jobs.map((j) => j.company), ['Meridian Rail']);
            // Case does not matter, and a % a caller typed is a character, not a wildcard.
            assert.strictEqual((await first(t, '/api/v1/jobs?q=PLATFORM')).count, 1);
            assert.strictEqual((await first(t, '/api/v1/jobs?q=%25')).count, 0);
            const all = await first(t, '/api/v1/jobs?limit=100');
            const dates = all.jobs.map((j) => j.posted_at);
            assert.deepStrictEqual(dates, [...dates].sort().reverse(), 'newest first');
        });

        await check('filters: remote, job type and location, with the facets counting the same scope', async () => {
            const remote = await first(t, '/api/v1/jobs?remote=true');
            assert.ok(remote.count > 0);
            assert.ok(remote.jobs.every((j) => j.remote === true));
            // Remotive's board carries remote work only, so nothing is on-site.
            const onSite = await first(t, '/api/v1/jobs?remote=false');
            assert.strictEqual(onSite.count, 0);
            const everything = (await first(t, '/api/v1/jobs?limit=100')).count;
            assert.strictEqual(remote.count, everything);

            const contract = await first(t, '/api/v1/jobs?type=contract');
            assert.deepStrictEqual(contract.jobs.map((j) => j.title), ['Content Marketer']);
            assert.strictEqual(contract.facets.matches, 1, 'the count must be what the filters match');
            assert.strictEqual(contract.facets.scope, everything, 'the type facet must not narrow its own scope');

            const germany = await first(t, '/api/v1/jobs?location=Germany');
            assert.deepStrictEqual(germany.jobs.map((j) => j.title), ['Frontend Engineer <script>alert("xss")</script>']);

            const combined = await first(t, '/api/v1/jobs?q=engineer&remote=true');
            assert.ok(combined.count >= 1 && combined.jobs.every((j) => /engineer/i.test(j.title)));
            const facetTypes = (await first(t, '/api/v1/jobs')).facets.type;
            assert.ok(facetTypes.length > 0 && facetTypes.every((x) => x.type && x.count > 0), JSON.stringify(facetTypes));
        });

        await check('the cursor pages through without repeating or losing a listing', async () => {
            const seen = [];
            let cursor = null;
            for (let i = 0; i < 5; i++) {
                const page = await first(t, `/api/v1/jobs?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
                seen.push(...page.jobs.map((j) => j.id));
                cursor = page.next;
                if (!cursor) break;
            }
            const all = (await first(t, '/api/v1/jobs?limit=100')).jobs.map((j) => j.id);
            assert.strictEqual(seen.length, all.length);
            assert.deepStrictEqual([...new Set(seen)].length, all.length, 'a listing was repeated');
            assert.deepStrictEqual(seen, all);
            // A cursor we did not write is refused rather than guessed at.
            assert.strictEqual((await t.get('/api/v1/jobs?cursor=nonsense')).status, 422);
        });

        await check('the list page shows every listing with its source named and linked back to the board', async () => {
            const html = (await t.get('/jobs')).text;
            assert.strictEqual((await t.get('/jobs')).status, 200);
            for (const [name, url] of [
                ['Remotive', 'https://remotive.com/remote-jobs/software-dev/support-engineer-1900123'],
                ['Remotive', 'https://remotive.com/remote-jobs/software-dev/platform-engineer-1900789'],
                ['Remotive', 'https://remotive.com/remote-jobs/marketing/content-marketer-1900456'],
            ]) {
                assert.ok(html.includes(name), `the source ${name} is not named on the list`);
                assert.ok(html.includes(`href="${url}"`), `the original listing ${url} is not linked on the list`);
            }
            assert.match(html, /rel="nofollow noopener external"/, 'the link back must be marked as external');
            // Filters and facets are on the page, and paging is a plain link (no JavaScript).
            assert.ok(html.includes('name="remote"') && html.includes('name="location"'), 'the filter form is missing');
            assert.match(html, /class="facets"/);
            assert.match(html, /href="\/jobs\?[^"]*remote=true"/, 'a facet link is missing');
        });

        await check('a search is an Atom feed with the same filters, and its page offers alerts through OpenVibe.Watch', async () => {
            const r = await t.get('/jobs.atom?q=platform&remote=true');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^application\/atom\+xml/);
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300');
            assert.match(r.text, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
            const entries = [...r.text.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
            assert.strictEqual(entries.length, 1, 'only the matching listing');
            assert.match(entries[0], /<title>Platform Engineer at Meridian Rail<\/title>/);
            assert.match(entries[0], /<link rel="alternate" type="text\/html" href="[^"]+\/jobs\/[^"]+"\/>/);
            assert.match(entries[0], /<author><name>Remotive<\/name><\/author>/);
            assert.match(r.text, /<link rel="self" href="[^"]*\/jobs\.atom\?q=platform&amp;remote=true"\/>/);
            const all = await t.get('/jobs.atom');
            const ids = [...all.text.matchAll(/<updated>([^<]+)<\/updated><author>/g)].map((m) => m[1]);
            assert.ok(ids.length >= 3 && ids.join() === [...ids].sort().reverse().join(), 'every listing, newest first');
            // The page links its feed, and Get alerts opens Watch's feed form with it filled in.
            const page = (await t.get('/jobs?q=platform&remote=true')).text;
            assert.ok(page.includes('<link rel="alternate" type="application/atom+xml" title="Jobs “platform” remote" href="/jobs.atom?q=platform&amp;remote=true">'), 'the feed link in the head');
            const alert = /href="(https:\/\/openvibe\.watch\/watches\/new\?[^"]+)">Get alerts for this search/.exec(page);
            assert.ok(alert, 'the alerts link');
            const u = new URL(alert[1].replace(/&amp;/g, '&'));
            assert.deepStrictEqual([u.searchParams.get('template'), new URL(u.searchParams.get('url')).pathname + new URL(u.searchParams.get('url')).search, u.searchParams.get('name')],
                ['feed', '/jobs.atom?q=platform&remote=true', 'Jobs: “platform” remote']);
        });

        await check('one listing: the board\'s fields, the excerpt, the source and "read the full listing on" link', async () => {
            const job = (await first(t, '/api/v1/jobs?q=Platform Engineer')).jobs[0];
            const r = await t.get(`/jobs/${job.id}`);
            assert.strictEqual(r.status, 200);
            const html = r.text;
            assert.ok(html.includes('Platform Engineer'));
            assert.ok(html.includes('Meridian Rail'));
            assert.ok(html.includes('Remote (EU)'));
            assert.ok(!html.includes('Remote (EU)</span> · Remote'), 'a location that says remote is not followed by "· Remote" again');
            assert.ok(html.includes('€70,000 – €85,000'), 'the salary the board gave');
            assert.ok(html.includes('<span class="chip chip-tag">kubernetes</span>'), 'the tags');
            assert.ok(html.includes('Read the full listing on Remotive'), 'no apply link');
            assert.ok(html.includes(`href="${job.url}"`), 'the apply link must be the original URL');
            assert.match(html, /<dt>Source<\/dt>/, 'the source is not stated');
            // The excerpt is shown; the tail of the description was never stored, so it cannot be shown.
            assert.ok(html.includes('You will run the platform other engineers build on'), 'the excerpt is missing');
            assert.ok(!html.includes('Waffle'), 'the full description was republished');
            assert.ok(html.length < 60_000, `the page is ${html.length} bytes: too much of the description is on it`);
            assert.ok(html.includes('/sources#remotive'), 'no link to the source\'s terms as applied');
        });

        await check('the listing page carries a valid JobPosting whose url is the original, not this page', async () => {
            const job = (await first(t, '/api/v1/jobs?q=Platform Engineer')).jobs[0];
            const html = (await t.get(`/jobs/${job.id}`)).text;
            assert.strictEqual((html.match(/application\/ld\+json/g) || []).length, 1, 'one JSON-LD script per page');
            const blocks = ldBlocks(html);
            const posting = blocks.find((b) => b['@type'] === 'JobPosting');
            assert.ok(posting, `no JobPosting node: ${JSON.stringify(blocks.map((b) => b['@type']))}`);
            assert.strictEqual(posting.title, 'Platform Engineer');
            assert.strictEqual(posting.url, job.url);
            assert.notStrictEqual(posting.url, `https://openvibe.work/jobs/${job.id}`);
            assert.strictEqual(posting.hiringOrganization.name, 'Meridian Rail');
            assert.strictEqual(posting.jobLocationType, 'TELECOMMUTE');
            assert.match(posting.datePosted, /^2026-09-29T/);
            assert.strictEqual(posting.identifier.name, 'remotive');
            assert.ok(posting.description.length <= 320);
            assert.ok(posting['@context'] === 'https://schema.org');
            // That one script also says which site the page belongs to and that it is OpenVibe's, the posting first.
            assert.strictEqual(blocks[0]['@type'], 'JobPosting', 'the posting is the first node');
            assert.ok(blocks.some((b) => b['@type'] === 'WebSite' && b.url === 'https://openvibe.work/'), `no WebSite node: ${JSON.stringify(blocks.map((b) => b['@type']))}`);
            assert.ok(blocks.some((b) => b['@type'] === 'Organization' && b['@id'] === 'https://openvibe.network/#org'), 'no OpenVibe Organization node');
            // The search page lists many listings but is not one job, so it carries no JobPosting.
            assert.ok(!ldBlocks((await t.get('/jobs')).text).some((b) => b['@type'] === 'JobPosting'), 'the listing page has no JobPosting');
            // Every JSON-LD block on the page parses (the escaping must survive a hostile title).
            assert.ok(blocks.length >= 1);
        });

        await check('a hostile title is escaped everywhere it appears, and never becomes markup or a URL', async () => {
            const job = (await first(t, '/api/v1/jobs?q=Frontend Engineer')).jobs[0];
            assert.ok(job.title.includes('<script>'), 'the fixture must carry the hostile title');
            for (const path of ['/jobs', `/jobs/${job.id}`, `/api/v1/jobs?q=Frontend Engineer`]) {
                const html = (await t.get(path)).text;
                assert.ok(!html.includes('<script>alert("xss")</script>'), `${path} rendered the title as markup`);
                assert.ok(!/window\.__pwned/.test(html), `${path} rendered the description's script`);
                if (path.startsWith('/jobs')) assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), `${path} did not escape the title`);
            }
            // The JSON-LD on its own page is still parseable JSON with the title as a string.
            const posting = ldBlocks((await t.get(`/jobs/${job.id}`)).text).find((b) => b['@type'] === 'JobPosting');
            assert.ok(posting.title.includes('<script>'));
        });

        await check('a listing that is not there is a 404 page and a problem+json, the same for any unknown id', async () => {
            for (const id of ['job_00000000000000000000000000', 'nope', "1' OR 1=1--"]) {
                const page = await t.get(`/jobs/${encodeURIComponent(id)}`);
                assert.strictEqual(page.status, 404, id);
                assert.match(page.text, /Listing not found/);
                const api = await t.get(`/api/v1/jobs/${encodeURIComponent(id)}`);
                assert.strictEqual(api.status, 404);
                assert.strictEqual(api.json().code, 'work.jobs.not_found');
            }
        });

        await check('every source is listed with its terms as applied and when it was last read', async () => {
            const api = await first(t, '/api/v1/sources');
            assert.deepStrictEqual(api.sources.map((s) => s.id).sort(), ['arbeitnow', 'hn-whoishiring', 'remoteok', 'remotive', 'weworkremotely']);
            // A board OpenVibe.Sources feeds has no read of its own here, so it is not asked for one.
            for (const src of api.sources.filter((x) => x.id === 'remotive')) {
                assert.ok(src.terms.length > 40, `${src.id} has no terms`);
                assert.match(src.terms, /link|attribute|mention|name/i, `${src.id}'s terms do not state the attribution rule`);
                assert.strictEqual(src.last_fetch.ok, true);
                assert.ok(src.last_fetch.finished_at);
                assert.ok(src.listings > 0);
            }
            const html = (await t.get('/sources')).text;
            assert.ok(html.includes('id="remotive"') && html.includes('id="remoteok"') && html.includes('id="arbeitnow"'));
            assert.ok(html.includes('Listing from Remotive') && html.includes('Listing from RemoteOK'));
            assert.match(html, /four a day/, 'Remotive\'s call limit is not stated');
        });

        await check('the API page shows its field names as code, never as escaped tags (UI note #1335)', async () => {
            const html = (await t.get('/docs')).text;
            assert.ok(html.includes('each with <code>new_count</code>'), 'the saved searches row names new_count as code');
            assert.ok(!/&lt;\/?code&gt;/.test(html), 'no escaped <code> anywhere on the page');
        });

        await check('the sitemap carries the newest listings and the site\'s own pages, and no private path', async () => {
            const xml = (await t.get('/sitemap.xml')).text;
            const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            const jobs = (await first(t, '/api/v1/jobs?limit=100')).jobs;
            for (const job of jobs) assert.ok(locs.includes(`https://openvibe.work/jobs/${job.id}`), `${job.id} is not in the sitemap`);
            for (const p of ['/', '/jobs', '/sources', '/docs', '/updates']) assert.ok(locs.includes(`https://openvibe.work${p}`), `${p} is not in the sitemap`);
            for (const p of ['/saved', '/auth/login', '/api/v1/jobs']) assert.ok(!xml.includes(`https://openvibe.work${p}`), `${p} must not be in the sitemap`);
            assert.ok(locs.length <= 1000 + 5);
        });

        await check('llms.txt sends a crawler to the listings and the sources, and robots keeps /saved out', async () => {
            const llms = (await t.get('/llms.txt')).text;
            assert.ok(llms.includes('(https://openvibe.work/jobs.md)'));
            assert.ok(llms.includes('(https://openvibe.work/sources.md)'));
            assert.ok(llms.includes('Arbeitnow, We Work Remotely, Hacker News: Who is hiring, Remotive, RemoteOK'), 'the sources are not named for a crawler');
            assert.ok(!llms.includes('/saved'), 'llms.txt names a private page');
            const robots = (await t.get('/robots.txt')).text;
            assert.ok(robots.includes('Disallow: /saved'));
            assert.ok(!/^Disallow: \/jobs(?:\/|\$|\*|\?\*?)?$/m.test(robots), 'the list, every listing and one filter stay open; only /jobs?*& and later pages are kept out');
        });

        await check('the home page is the search box, the latest listings and the sources with their counts', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            assert.ok(r.text.includes('Find work.'), 'the hero');
            assert.match(r.text, /action="\/jobs"/, 'the search box');
            assert.ok(r.text.includes('Latest remote jobs'));
            assert.ok(r.text.includes('Platform Engineer'), 'no listing on the home page');
            for (const [name, url] of [['Arbeitnow', 'https://www.arbeitnow.com/'], ['Remotive', 'https://remotive.com/'], ['RemoteOK', 'https://remoteok.com/']]) {
                assert.ok(r.text.includes(`href="${url}"`), `the source ${name} is not linked on the home page`);
            }
            assert.match(r.text, /no paywall/i, '"how it works" does not say what is behind a paywall (nothing)');
            for (const h of ['Browse by field', 'Jobs by city', 'Companies with the most openings', 'Questions people ask']) assert.ok(r.text.includes(h), `the home has "${h}"`);
            assert.match(r.text, /<li><a href="\/companies\/[a-z0-9-]+"><b>[^<]+<\/b><span>\d+ open listings?<\/span>/, 'a company card opens its company page, with its count');
            assert.match(r.text, /"@type":"ItemList"/, 'the latest remote jobs are an ItemList');
            // Structured data states only what the page shows: each list item's name is visible text (the release
            // browser check fails a list whose names are not, 2026-10-23).
            const visible = (html) => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
            const itemNames = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]))
                .filter((d) => d['@type'] === 'ItemList').flatMap((d) => d.itemListElement.map((x) => x.name || (x.item && x.item.name)));
            for (const page of ['/', '/companies']) {
                const h = (await t.get(page)).text;
                const names = itemNames(h);
                assert.ok(names.length, `${page} has a list`);
                for (const nm of names) assert.ok(visible(h).includes(nm), `${page}: list item "${nm}" is not on the page`);
            }
        });

        await check('search is limited per caller, and past it the API says so with Retry-After', async () => {
            // A fixed clock: on the real one a run that crosses a minute boundary starts a fresh budget and the
            // 61st search never sees 60 in one minute.
            const clock = Date.UTC(2026, 8, 27, 12, 0, 15);
            const busy = await boot({ callerLimits: true, limitsNow: () => clock });
            try {
                await busy.ctx.ingest.runAll();
                let limited = null;
                for (let i = 0; i < 70 && !limited; i++) {
                    const r = await busy.get('/api/v1/jobs?q=engineer', { headers: { 'x-forwarded-for': '10.9.9.9' } });
                    if (r.status === 429) limited = r;
                }
                assert.ok(limited, 'the search budget never engaged');
                assert.strictEqual(limited.json().code, 'rate_limited');
                assert.ok(Number(limited.headers.get('retry-after')) > 0);
                // Reading one listing is a plain read, not the search budget, and still works.
                assert.strictEqual((await busy.get('/api/v1/sources')).status, 200);
            } finally { await busy.close(); }
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
