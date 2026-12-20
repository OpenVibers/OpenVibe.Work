'use strict';
/**
 * /glossary (plan-link-graph-1218 piece 7, Work): the per-site glossary page rendered from the network
 * term registry. The registry client caches by TTL, serves its last good entry when a refresh fails,
 * and propagates the failure when it has nothing — the page then answers an honest 503. Entries
 * without a label or an https target never reach the page.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { startNetwork } = require('./helpers/mocks');
const { createGlossaryClient, cleanTerm, glossaryPage } = require('../server/glossary');

const TERMS = {
    version: '2026-12-20.1',
    terms: [
        { id: 't1', label: 'OpenVibe.Work', url: 'https://openvibe.work/', summary: 'Find work on open job boards.', site: 'work', kind: 'site', aliases: ['Work'] },
        { id: 't2', label: 'WebRTC', url: 'https://openvibe.wiki/s/openvibe/webrtc', summary: 'Real-time media in the browser.', site: 'wiki', kind: 'concept', aliases: [] },
        { id: 't3', label: 'javascript:alert(1)', url: 'javascript:alert(1)', kind: 'concept' },
        { id: 't4', label: '', url: 'https://openvibe.work/no-label', kind: 'site' },
        'not-an-object',
    ],
};
const jsonRes = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });

(async () => {
    assert.equal(cleanTerm(null), null);
    assert.equal(cleanTerm({ label: 'X', url: 'javascript:alert(1)' }), null);
    assert.equal(cleanTerm({ label: 'X', url: 'http://openvibe.work/' }), null, 'http targets are not linked');
    assert.equal(cleanTerm({ label: ' ', url: 'https://openvibe.work/' }), null);
    assert.deepStrictEqual(cleanTerm(TERMS.terms[0]).aliases, ['Work']);

    let now = 1000000;
    let calls = 0;
    let fail = false;
    const client = createGlossaryClient({
        networkUrl: 'https://network.test', ttlMs: 60000, now: () => now,
        fetchImpl: async () => { calls++; if (fail) throw new Error('registry down'); return jsonRes(TERMS); },
    });
    const first = await client.list();
    assert.equal(first.version, '2026-12-20.1');
    assert.deepStrictEqual(first.terms.map((t) => t.id), ['t1', 't2'], 'bad entries filtered');
    await client.list();
    assert.equal(calls, 1, 'fresh cache serves without fetching');
    now += 61000;
    await client.list();
    assert.equal(calls, 2, 'expired cache refetches');
    fail = true;
    now += 61000;
    assert.equal((await client.list()).terms.length, 2, 'failed refresh serves the last good entry');
    const empty = createGlossaryClient({ networkUrl: 'https://network.test', fetchImpl: async () => { throw new Error('down'); } });
    await assert.rejects(empty.list(), /down/);
    const badStatus = createGlossaryClient({ networkUrl: 'https://network.test', fetchImpl: async () => jsonRes({}, false, 503) });
    await assert.rejects(badStatus.list(), /503/);

    const page = String(glossaryPage({ version: 'v9', terms: [
        { label: 'WebRTC', url: 'https://openvibe.wiki/s/openvibe/webrtc', summary: 'Real-time media.', site: 'wiki', kind: 'concept', aliases: [] },
        { label: 'OpenVibe.Work', url: 'https://openvibe.work/', summary: 'Find work.', site: 'work', kind: 'site', aliases: ['Work'] },
        { label: '<script>alert(1)</script>', url: 'https://openvibe.work/x', summary: '', site: '', kind: 'site', aliases: [] },
    ] }));
    assert.ok(page.indexOf('>Sites<') > -1 && page.indexOf('>Sites<') < page.indexOf('>Concepts<'), 'plan kind order: sites before concepts');
    assert.ok(page.indexOf('&lt;script&gt;') > -1 && !page.includes('<script>alert(1)</script>'), 'labels are escaped');
    assert.match(page, /Also called: Work/);
    assert.match(page, /version v9/);
    assert.match(String(glossaryPage({ terms: [] })), /Nothing is in the network glossary yet/);

    const upstream = await startNetwork();
    const stub = http.createServer((req, res) => {
        if (req.url.startsWith('/api/v1/terms')) {
            res.writeHead(200, { 'content-type': 'application/json', etag: `"${TERMS.version}"` });
            return res.end(JSON.stringify(TERMS));
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            try {
                const headers = { ...req.headers };
                delete headers.host; delete headers['content-length']; delete headers.connection; delete headers['accept-encoding'];
                const r = await fetch(new URL(req.url, upstream.url), {
                    method: req.method, headers,
                    body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks), redirect: 'manual',
                });
                const out = {};
                r.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k.toLowerCase())) out[k] = v; });
                res.writeHead(r.status, out);
                res.end(Buffer.from(await r.arrayBuffer()));
            } catch (e) { res.writeHead(502); res.end(String(e && e.message)); }
        });
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const t = await boot({ env: { OV_NETWORK_URL: `http://127.0.0.1:${stub.address().port}` } });
    try {
        await check('/glossary renders the stub registry anonymously, with JSON-LD', async () => {
            const r = await t.get('/glossary');
            assert.strictEqual(r.status, 200, r.text.slice(0, 400));
            assert.ok(r.text.includes('>OpenVibe.Work</a>'), 'site term linked by label');
            assert.ok(r.text.includes('https://openvibe.work/'), 'site target present');
            assert.ok(r.text.includes('WebRTC'), 'concept term listed');
            assert.ok(!r.text.includes('javascript:alert(1)'), 'non-https targets never render');
            assert.ok(r.text.includes('ItemList'), 'JSON-LD list rides the page');
        });
    } finally {
        await t.close();
        await upstream.close();
        stub.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
