'use strict';
/**
 * The searches people make, as pages of their own (server/jobs/landing.js, server/http/landing-pages.js): which exist is read
 * from the open listings, one city is one page however the boards spell it, a number on a link is the number behind it, a thin
 * page is not offered to search engines, and the old ?filters name the page that replaces them.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const landing = require('../server/jobs/landing');

(async () => {
    await check('a location names cities, not countries, regions, offices or "Remote"', () => {
        const names = (l) => [...landing.citiesOf(l)].map(([slug, name]) => `${slug}=${name}`);
        assert.deepStrictEqual(names('München'), ['munich=Munich']);
        assert.deepStrictEqual(names('Munich, Bavaria, Germany'), ['munich=Munich']);
        assert.deepStrictEqual(names('Berlin, Hamburg or Köln'), ['berlin=Berlin', 'hamburg=Hamburg', 'cologne=Cologne']);
        assert.deepStrictEqual(names('HQ Berlin'), ['berlin=Berlin']);
        assert.deepStrictEqual(names('DE-Berlin'), ['berlin=Berlin']);
        assert.deepStrictEqual(names('Greater London'), ['london=London']);
        assert.deepStrictEqual(names('NYC'), ['new-york=New York']);
        assert.deepStrictEqual(names('Frankfurt am Main'), ['frankfurt=Frankfurt']);
        assert.deepStrictEqual(names('The Hague'), ['the-hague=The Hague']);
        for (const none of ['', null, 'Remote', 'Remote (EU)', 'US Only', 'Germany', 'Deutschland', 'Allemagne', 'Niedersachsen', 'Anywhere in the world', 'Homeoffice', 'Bergmannstr', 'Headquarter', '10115']) {
            assert.deepStrictEqual(names(none), [], String(none));
        }
    });

    const t = await boot();
    try {
        const s = t.ctx.s;
        let id = 0;
        const add = async (title, location, o = {}) => {
            id += 1;
            const key = `job_${String(id).padStart(26, '0')}`;
            const at = new Date(Date.now() - (o.days || 0) * 86400e3 - id * 1000).toISOString();
            await s.db.query(`INSERT INTO work_listings (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt, search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
                VALUES ($1, 'remotive', $1, 'https://remotive.com/x', $2, $3, $4, $5, $6, $7, $8, 'A short excerpt.', lower($2), $9, $9, $9, $9, $9, false)`,
            [key, title, o.company || 'Acme', location, !!o.remote, o.tags || '', o.type || null, o.salary || null, at]);
            return key;
        };
        // Munich in three spellings, 35 designers; Berlin with a few; a place too small for a page of its own.
        for (let i = 0; i < 35; i += 1) await add(`Product Designer ${i}`, ['München', 'Munich, Bavaria', 'Munich'][i % 3], { type: i % 2 ? 'Vollzeit' : 'Full Time', company: i % 2 ? 'Acme' : 'Helles Werk', salary: i === 0 ? '60,000 EUR' : null, days: i < 5 ? 0 : 20 });
        for (let i = 0; i < 9; i += 1) await add(`Backend Developer ${i}`, 'Berlin', { remote: true, type: 'Praktikum' });
        const small = await add('Baker', 'Kleinstadt');
        const first = `job_${'1'.padStart(26, '0')}`;

        await check('one city is one page: every spelling, what can be said about it, and who is hiring', async () => {
            const r = await t.get('/jobs/in/munich');
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<h1>Jobs in Munich<\/h1>/);
            assert.ok(r.text.includes('35 open listings from 2 companies, 5 new this week. 1 states the pay.'), 'counted from the rows');
            assert.match(r.text, /<link rel="canonical" href="https:\/\/openvibe\.work\/jobs\/in\/munich">/);
            assert.match(r.text, /<meta name="robots" content="index, follow/);
            assert.ok(r.text.includes('href="/companies/helles-werk"') && r.text.includes('href="/jobs/in/munich/design"'));
            assert.ok(r.text.includes('BreadcrumbList') && r.text.includes('ItemList'));
        });

        await check('another spelling goes to the city\'s own address; a place with nothing open is a 404', async () => {
            const r = await t.get('/jobs/in/munchen/design');
            assert.deepStrictEqual([r.status, r.headers.get('location')], [301, '/jobs/in/munich/design']);
            for (const p of ['/jobs/in/atlantis', '/jobs/in/munich/nothing', '/jobs/type/wizard', '/jobs/field/nothing', '/jobs/in/munich?page=99', '/jobs/in/munich?page=x', '/jobs/in/__proto__', '/jobs/remote/constructor']) {
                assert.strictEqual((await t.get(p)).status, 404, p);
            }
        });

        await check('later pages are their own canonical, hold the rest, and link back', async () => {
            const one = (await t.get('/jobs/in/munich')).text;
            const two = await t.get('/jobs/in/munich?page=2');
            assert.strictEqual(two.status, 200);
            assert.match(two.text, /<link rel="canonical" href="https:\/\/openvibe\.work\/jobs\/in\/munich\?page=2">/);
            assert.ok(one.includes('href="/jobs/in/munich?page=2"') && two.text.includes('href="/jobs/in/munich"'));
            const ids = (x) => new Set([...x.matchAll(/id="(job_[0-9a-z]{26})"/g)].map((m) => m[1]));
            const [a, b] = [ids(one), ids(two.text)];
            assert.deepStrictEqual([a.size, b.size, [...a].filter((x) => b.has(x)).length], [30, 5, 0], 'every listing once');
        });

        await check('every number on a link is the number of listings behind it', async () => {
            const browse = (await t.get('/jobs/browse')).text;
            const links = [...browse.matchAll(/<a href="(\/jobs\/(?:in|type|field|remote)[^"]*)">[^<]*<span>([\d,]+)<\/span>/g)].map((m) => [m[1], Number(m[2].replace(/,/g, ''))]);
            assert.ok(links.length >= 5, 'the browse page lists them');
            for (const [href, count] of links) {
                const page = await t.get(href);
                assert.strictEqual(page.status, 200, href);
                assert.ok(page.text.includes(`<p class="lede">${count} open listing`), `${href} says ${count}`);
            }
        });

        await check('a thin page answers but is not offered: noindex, in no list, not in the sitemap', async () => {
            const r = await t.get('/jobs/in/kleinstadt');
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<meta name="robots" content="noindex/);
            assert.ok(!(await t.get('/jobs/browse')).text.includes('/jobs/in/kleinstadt'));
            const map = (await t.get('/sitemap.xml')).text;
            assert.ok(!map.includes('/jobs/in/kleinstadt') && map.includes('https://openvibe.work/jobs/in/munich<') && map.includes('https://openvibe.work/jobs/in/munich/design<') && map.includes('https://openvibe.work/jobs/browse<'));
            assert.match(map, new RegExp(`<loc>https://openvibe.work/jobs/${small}</loc>\\s*<lastmod>\\d{4}-\\d{2}-\\d{2}`), 'a listing says when it came');
        });

        await check('remote, a type and a field are pages too, named the way people say them', async () => {
            for (const [p, title] of [['/jobs/remote', 'Remote jobs'], ['/jobs/type/internship', 'Internships'], ['/jobs/field/design', 'Design jobs'], ['/jobs/in/berlin/internship', 'Internships in Berlin'], ['/jobs/remote/software-engineering', 'Remote software engineering jobs']]) {
                const r = await t.get(p);
                assert.strictEqual(r.status, 200, p);
                assert.ok(r.text.includes(`<h1>${title}</h1>`), `${p}: ${title}`);
            }
        });

        await check('the old filters name the page that replaces them; a search in words stays a search', async () => {
            const canonical = async (p) => /<link rel="canonical" href="https:\/\/openvibe\.work([^"]*)">/.exec((await t.get(p)).text)[1];
            assert.strictEqual(await canonical('/jobs?location=M%C3%BCnchen'), '/jobs/in/munich');
            assert.strictEqual(await canonical('/jobs?q=&location=munich&type=full-time&remote='), '/jobs/in/munich/full-time');
            assert.strictEqual(await canonical('/jobs?q=designer'), '/jobs');
            assert.strictEqual(await canonical('/jobs?location=kleinstadt'), '/jobs', 'a thin page is nobody\'s canonical');
        });

        await check('a listing links up to its pages, the home to cities and fields, and each page has its Markdown twin', async () => {
            const job = (await t.get(`/jobs/${first}`)).text;
            assert.ok(job.includes('href="/jobs/in/munich/design"') && job.includes('href="/jobs/in/munich"') && job.includes('href="/jobs/field/design"'));
            assert.ok((await t.get('/')).text.includes('href="/jobs/browse"'));
            const twin = await t.get('/jobs/in/munich.md');
            assert.strictEqual(twin.status, 200);
            assert.match(twin.headers.get('content-type'), /^text\/markdown/);
            assert.ok(twin.text.includes('Jobs in Munich') && twin.text.includes('Product Designer'));
        });

        await check('Sources leads each board with its refresh and a link to the original board', async () => {
            const r = await t.get('/sources');
            assert.strictEqual(r.status, 200);
            const block = (/<section class="source-block"[\s\S]*?<\/section>/.exec(r.text) || [''])[0];
            assert.ok(block.includes('Latest successful refresh:'), block.slice(0, 300));
            assert.ok(block.indexOf('Latest successful refresh:') < block.indexOf('Its terms, as applied here'), 'the refresh leads the integration details');
            assert.ok(block.includes('Open Arbeitnow'), 'the original board is a visible link');
        });

        await check('a listing that ends leaves its pages', async () => {
            await s.db.query("UPDATE work_listings SET expired = true WHERE location = 'Berlin'");
            assert.strictEqual((await t.get('/jobs/in/berlin')).status, 404);
            assert.strictEqual((await t.get('/jobs/in/munich')).status, 200);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
