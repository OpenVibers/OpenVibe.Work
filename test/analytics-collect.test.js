'use strict';
/**
 * Work's wiring of openvibe-sdk/analytics forService (the SDK tests the collector itself): off when unset or in a
 * restore drill; when on, mounted before every route with Work's site, credentials and router prefixes, and stopped
 * last when the process stops.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createLifecycle } = require('../server/index');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');

async function fakeNetwork() {
    const calls = { tokens: [], events: [], auth: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/oauth/token') {
                calls.tokens.push(raw);
                return res.end(JSON.stringify({ access_token: 'svc-token', token_type: 'Bearer', expires_in: 300 }));
            }
            if (req.url !== '/api/v1/analytics/ingest') { res.statusCode = 404; return res.end('{}'); }
            calls.auth.push(req.headers.authorization);
            calls.events.push(...JSON.parse(raw).events);
            res.statusCode = 202;
            return res.end();
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    return { url, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

(async () => {
    await check('analytics is off without ANALYTICS_INGEST_URL and in a restore drill', async () => {
        for (const env of [{}, { ANALYTICS_INGEST_URL: 'http://127.0.0.1:9/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY, WORK_DRILL: '1' }]) {
            const t = await boot({ env });
            try { assert.strictEqual(t.ctx.traffic, null, JSON.stringify(env)); } finally { await t.close(); }
        }
    });

    await check('configured, every route is counted with its full template, Work\'s site and Work\'s ingest token', async () => {
        const net = await fakeNetwork();
        const t = await boot({ env: { ANALYTICS_INGEST_URL: `${net.url}/api/v1/analytics/ingest`, ANALYTICS_VISITOR_KEY: VISITOR_KEY, OV_NETWORK_INTERNAL_URL: net.url } });
        try {
            for (const p of ['/openapi.json', '/api/v1/ping', '/auth/me', '/jobs']) {
                assert.strictEqual((await t.get(p, { headers: { 'X-Forwarded-For': '203.0.113.7' } })).status, 200, p);
            }
            // A request is counted on the server's 'finish', which can come after the client has read the body.
            for (const end = Date.now() + 2000; t.ctx.traffic.stats().captured < 4 && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
            await t.ctx.traffic.flush();
            assert.deepStrictEqual(net.calls.events.map((e) => e.route).sort(), ['/api/v1/ping', '/auth/me', '/jobs', '/openapi.json']);
            assert.ok(net.calls.events.every((e) => e.site === 'openvibe.work' && /^[0-9a-f]{64}$/.test(e.visitor)));
            assert.ok(!JSON.stringify(net.calls.events).includes('203.0.113.7'), 'no raw address is sent');
            assert.ok(net.calls.tokens[0].includes('client_id=work') && net.calls.tokens[0].includes('network.analytics.ingest'));
            assert.ok(net.calls.auth.every((a) => a === 'Bearer svc-token'));
        } finally { await t.close(); await net.close(); }
    });

    await check('the process stop stops analytics last, after the store and the subscriptions', async () => {
        const steps = [];
        const ctx = { keys: { client: { stop() {} } }, s: { close: async () => { steps.push('store'); } }, traffic: { stop: async () => { steps.push('traffic'); } } };
        const server = http.createServer();
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        await createLifecycle({ server, ctx, exit() {}, signals: false, extra: [() => { steps.push('subscriptions'); }] }).stop('SIGTERM');
        assert.deepStrictEqual(steps, ['store', 'subscriptions', 'traffic']);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
