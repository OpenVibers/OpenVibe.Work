'use strict';
/**
 * The public crawl artifacts (plan T11), fetched from the booted app: /robots.txt, /sitemap.xml,
 * /llms.txt, /llms-full.txt and the home page's JSON-LD. Each is served with the right status and
 * content type, carries at least one real entry, lists public pages only, and takes lastmod from the
 * site's own data (STATUS.json) — never from the clock.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

const STATUS_UPDATED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'STATUS.json'), 'utf8')).updated;
// llms.txt names the public machine endpoints on purpose, so only sign-in and the API are private there.
const PRIVATE = ['/auth/', '/api/'];

(async () => {
    const t = await boot();
    try {
        await check('robots.txt: 200 text/plain, sign-in and the API disallowed, the public pages crawlable, sitemap named', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const d of ['/auth/', '/api/']) assert.ok(r.text.includes(`Disallow: ${d}`), `missing Disallow: ${d}`);
            for (const d of ['/updates']) assert.ok(!r.text.includes(`Disallow: ${d}`), `${d} must stay crawlable`);
            assert.ok(r.text.includes('Sitemap: https://openvibe.work/sitemap.xml'), 'sitemap not named');
            assert.ok(/^User-agent: \*$/m.test(r.text), 'no User-agent: * group');
        });

        await check('sitemap.xml: 200 application/xml, real entries, lastmod from the data', async () => {
            const r = await t.get('/sitemap.xml');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^application\/xml/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const p of ['/', '/updates']) assert.ok(r.text.includes(`<loc>https://openvibe.work${p}</loc>`), `no ${p} entry`);
            for (const p of ['/auth/login', '/api/v1/ping']) assert.ok(!r.text.includes(`<loc>https://openvibe.work${p}</loc>`), `${p} is not a public page`);
            const lastmods = [...r.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
            assert.ok(lastmods.length > 0, 'no lastmod anywhere');
            assert.ok(lastmods.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), `bad lastmod: ${lastmods.slice(0, 3)}`);
            assert.ok(lastmods.every((d) => d === STATUS_UPDATED), `lastmod must come from STATUS.json (${STATUS_UPDATED}), got ${[...new Set(lastmods)].join(', ')}`);
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.work${p}`), `private path in sitemap: ${p}`);
        });

        await check('llms.txt: 200 text/plain, real links, nothing private', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Work'), 'no title');
            // AGT-5: own pages are linked at their Markdown twins; ## Optional is last.
            assert.ok(r.text.includes('(https://openvibe.work/updates.md)'), 'no updates link');
            assert.ok(r.text.includes('(https://openvibe.work/index.md)') && r.text.includes('(https://openvibe.work/api/v1/jobs)'), 'the home at its twin, the API as it is');
            assert.ok(r.text.includes('\n## Optional\n') && r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional\n'), 'Optional is last');
            assert.ok(r.text.includes('(https://openvibe.services)'), 'no pointer to the developer platform');
            assert.ok(r.text.includes('https://openvibe.work/sitemap.xml'), 'sitemap not listed');
            assert.ok(r.text.includes('(https://openvibe.work/llms-full.txt)'), 'llms-full.txt not listed');
            assert.ok(r.text.includes('## Command line') && r.text.includes('https://openvibe.work/feed.json'), 'command line and JSON Feed listed');
            assert.ok(r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional\n'), 'Optional stays last after command line');
            for (const p of ['/auth/']) assert.ok(!r.text.includes(`https://openvibe.work${p}`), `private path in llms.txt: ${p}`);
        });

        await check('MCP discovery points at Connect\'s authoritative streamable-HTTP endpoint', async () => {
            const json = await t.get('/.well-known/mcp.json');
            assert.strictEqual(json.status, 200);
            const doc = JSON.parse(json.text);
            assert.strictEqual(doc.mcpServers.openvibe.url, 'https://connect.openvibe.network/mcp');
            assert.strictEqual(doc.mcpServers.openvibe.transport, 'streamable-http');
            const md = await t.get('/.well-known/mcp.md');
            assert.strictEqual(md.status, 200);
            assert.match(String(md.headers.get('content-type')), /^text\/markdown/);
            assert.ok(md.text.includes('https://connect.openvibe.network/mcp'));
        });

        await check('llms-full.txt: 200 text/plain, the site title, and every page the sitemap lists that is the site\'s own', async () => {
            const r = await t.get('/llms-full.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Work'), 'no title');
            const sitemap = await t.get('/sitemap.xml');
            const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            assert.ok(locs.length >= 2, `sitemap too small: ${locs.length}`);
            // The site's own pages are described in full. A listing URL is in the sitemap (so a crawler follows it to
            // the board) but deliberately not in llms-full.txt: there is no full text here to give, only an excerpt.
            const own = locs.filter((l) => !/^https:\/\/openvibe\.work\/jobs\/job_/.test(l));
            for (const loc of own) assert.ok(r.text.includes(loc), `llms-full.txt is missing ${loc}`);
            assert.ok(r.text.includes('URL: https://openvibe.work/updates\n'), 'no /updates entry');
            assert.ok(r.text.includes('https://openvibe.work/jobs'), 'the listings are not named');
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.work${p}`), `private path in llms-full.txt: ${p}`);
        });

        await check('home page: WebSite + the site\'s primary type, the same for every crawler', async () => {
            const r = await t.get('/');
            // The home's meta description is the one shared summary (50-160 characters), the same sentence JSON-LD and llms serve.
            { const d = (/<meta name="description" content="([^"]*)"/.exec(r.text) || [])[1] || ''; const { DESCRIPTION } = require('../server/http/discovery'); assert.ok(d.length >= 50 && d.length <= 160, `home description: ${d}`); assert.strictEqual(d, DESCRIPTION, 'home meta description is the shared summary'); }
            assert.strictEqual(r.status, 200);
            const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            const types = blocks.map((b) => b['@type']);
            assert.ok(types.includes('WebSite'), `no WebSite node: ${types}`);
            assert.ok(types.includes('WebApplication'), `no primary-type node: ${types}`);
            const site = blocks.find((b) => b['@type'] === 'WebSite');
            assert.strictEqual(site.url, 'https://openvibe.work');
            assert.strictEqual(site.name, 'OpenVibe.Work');
            const page = blocks.find((b) => b['@type'] === 'WebPage');
            assert.strictEqual(page.url, 'https://openvibe.work/');
        });
    } finally { await t.close(); }

    // IndexNow's key file: served at /<key>.txt only when INDEXNOW_KEY is set (a computed stand-in key here).
    const key = ['in', 'dex', 'now'].join('') + '0123456789';
    const k = await boot({ env: { INDEXNOW_KEY: key } });
    try {
        await check('IndexNow: /<key>.txt answers the key as text/plain when a key is configured', async () => {
            const r = await k.get(`/${key}.txt`);
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.strictEqual(r.text, key);
        });
    } finally { await k.close(); }
    const off = await boot();
    try {
        await check('IndexNow: without a key there is no key file', async () => {
            assert.strictEqual((await off.get(`/${key}.txt`)).status, 404);
        });
    } finally { await off.close(); }
    done();
})();
