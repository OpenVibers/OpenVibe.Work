'use strict';
// M6-1 (layout/discovery slice; server/http/pages.js is held by #483): the
// layout fallback description is the one shared summary discovery's JSON-LD
// and llms.txt already serve, and the default title leads with the tagline
// and carries the brand suffix instead of the colon form.
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes, homeJsonLd, DESCRIPTION } = require('../server/http/discovery');

const SHARED = 'OpenVibe.Work — Find work on open job boards. Every listing names its source; searchable and free to read, no account needed.';
const config = { baseUrl: 'https://openvibe.work' };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

function get(server, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

let failed = 0;
const check = async (name, fn) => {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
};

(async () => {
    await check('the layout defaults are the shared summary and suffixed tagline title', () => {
        const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>' }));
        assert.strictEqual(titleOf(html), 'Find work on open job boards · OpenVibe.Work');
        assert.ok(titleOf(html).length <= 60, `default title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'description'), SHARED);
        assert.strictEqual(metaOf(html, 'og:description'), SHARED);
        assert.strictEqual(metaOf(html, 'twitter:description'), SHARED);
        assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
        assert.strictEqual(DESCRIPTION, SHARED, 'discovery DESCRIPTION is the shared summary');
        assert.ok(JSON.stringify(homeJsonLd(config)).includes(SHARED), 'homeJsonLd carries the shared summary');
    });

    await check('a short title still carries the site suffix', () => {
        const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/jobs', title: 'Jobs', body: '<p>x</p>' }));
        assert.strictEqual(titleOf(html), 'Jobs · OpenVibe.Work');
    });

    await check('served llms.txt summary is the shared summary', async () => {
        const app = express();
        app.use(createDiscoveryRoutes({ config, s: { db: { many: async () => [] } } }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const llms = await get(server, '/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.body.includes(`> ${SHARED}`), 'llms.txt summary is the shared summary');
        } finally { server.close(); }
    });

    await check('the served homepage carries the shared summary in meta, OG, X and JSON-LD', async () => {
        const { boot } = require('./helpers/boot');
        const t = await boot();
        try {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200, 'home answers');
            assert.strictEqual(metaOf(r.text, 'description'), SHARED, 'home meta description is the shared summary');
            assert.strictEqual(metaOf(r.text, 'og:description'), SHARED, 'home og:description is the shared summary');
            assert.strictEqual(metaOf(r.text, 'twitter:description'), SHARED, 'home twitter:description is the shared summary');
            const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => JSON.parse(m[1]));
            const nodes = blocks.flatMap((b) => (b['@graph'] || [b]));
            for (const type of ['WebSite', 'WebPage', 'WebApplication']) {
                const node = nodes.find((b) => b['@type'] === type);
                if (type !== 'WebApplication') assert.ok(node, `${type} JSON-LD node present`);
                if (node) assert.strictEqual(node.description, SHARED, `${type} JSON-LD description is the shared summary`);
            }
        } finally { await t.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
