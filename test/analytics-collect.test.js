'use strict';
/**
 * Analytics P1 collector wiring (server/analytics.js, plan-analytics-1219 module 1):
 * - with ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY configured, a finished request becomes one bounded
 *   event posted to Network's ingest with Work's service token scoped network.analytics.ingest; the
 *   visitor is a daily-rotating salted hash, no account is named, and no raw address enters the batch;
 * - unset ingest URL: off (null), nothing mounted or sent;
 * - half-configured or drill mode: off with one warning, never a boot failure;
 * - an ingest 401 invalidates the cached service token and the next batch fetches a fresh one.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createAnalyticsCollector, createTokenClient, SITE, INGEST_SCOPE } = require('../server/analytics');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };

async function startFakeNetwork({ tokens = ['svc-token-1', 'svc-token-2'], rejectToken = null } = {}) {
    const calls = { tokens: [], ingest: [] };
    const queue = [...tokens];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://fake.test');
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            const send = (status, body) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(body == null ? '' : JSON.stringify(body));
            };
            if (url.pathname === '/oauth/token') {
                calls.tokens.push({ url: req.url, body: raw });
                const token = queue.shift() || `svc-token-${calls.tokens.length}`;
                return send(200, { access_token: token, expires_in: 300 });
            }
            if (url.pathname === '/api/v1/analytics/ingest') {
                const auth = String(req.headers.authorization || '');
                let body = null;
                try { body = JSON.parse(raw || '{}'); } catch { /* */ }
                calls.ingest.push({ url: req.url, auth, body });
                if (rejectToken && auth === `Bearer ${rejectToken}`) return send(401, { error: 'invalid_token' });
                return send(202, null);
            }
            return send(404, { error: 'not found' });
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    return { url, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

(async () => {
    await check('analytics collector is off when unset, half-configured or in a restore drill', () => {
        const fake = async () => { throw new Error('must not fetch'); };
        assert.strictEqual(createAnalyticsCollector({ env: {}, fetchImpl: fake, log: silent }), null, 'no ingest URL: no collector');
        const warnings = [];
        const logged = { warn: (m) => warnings.push(String(m)), log() {}, error() {} };
        const base = { OV_NETWORK_INTERNAL_URL: 'http://network.test', OV_OAUTH_CLIENT_ID: 'work', OV_OAUTH_CLIENT_SECRET: 'work-secret' };
        assert.strictEqual(createAnalyticsCollector({
            env: { ...base, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest' }, fetchImpl: fake, log: logged,
        }), null, 'ingest without a visitor key: no collector');
        assert.match(warnings.join('\n'), /ANALYTICS_VISITOR_KEY/, 'the missing visitor key is warned');
        warnings.length = 0;
        assert.strictEqual(createAnalyticsCollector({
            env: { ...base, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY, OV_OAUTH_CLIENT_SECRET: '' },
            fetchImpl: fake, log: logged,
        }), null, 'ingest without a service token: no collector');
        assert.match(warnings.join('\n'), /OAuth client/, 'the missing client credentials are warned');
        assert.strictEqual(createAnalyticsCollector({
            env: { ...base, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY, WORK_DRILL: '1' },
            fetchImpl: fake, log: logged,
        }), null, 'restore drill: no outbound collector');
    });

    await check('unconfigured Work mounts no analytics collector and sends nothing', async () => {
        const t = await boot();
        try {
            assert.strictEqual(t.ctx.analytics, null, 'no analytics collector without ANALYTICS_INGEST_URL');
            assert.strictEqual((await t.get('/api/health')).status, 200);
        } finally { await t.close(); }
    });

    await check('configured collector posts one hashed, token-scoped Work event and stop flushes it', async () => {
        const fake = await startFakeNetwork();
        const t = await boot({ env: { ANALYTICS_INGEST_URL: `${fake.url}/api/v1/analytics/ingest`, ANALYTICS_VISITOR_KEY: VISITOR_KEY, OV_NETWORK_INTERNAL_URL: fake.url } });
        try {
            assert.ok(t.ctx.analytics && typeof t.ctx.analytics.flush === 'function', 'createApp mounts the collector when env is configured');
            const res = await t.get('/api/health', { headers: { 'X-Forwarded-For': '203.0.113.7' } });
            assert.strictEqual(res.status, 200);
            await t.ctx.analytics.flush();
            const events = fake.calls.ingest.flatMap((entry) => (entry.body && entry.body.events) || []);
            const hit = events.find((e) => e.route === '/api/health' && e.site === 'openvibe.work');
            assert.ok(hit, `health event captured: ${JSON.stringify(events.slice(0, 3))}`);
            assert.strictEqual(hit.site, SITE);
            assert.strictEqual(hit.method, 'GET');
            assert.strictEqual(hit.status, 200);
            assert.match(hit.visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
            assert.strictEqual(hit.account, null, 'no account named by the collector alone');
            assert.strictEqual(fake.calls.tokens.length, 1, 'one service token fetched');
            assert.match(fake.calls.tokens[0].url, /\/oauth\/token$/);
            assert.ok(fake.calls.tokens[0].body.includes(INGEST_SCOPE), `token scoped to ingest: ${fake.calls.tokens[0].body}`);
            assert.strictEqual(fake.calls.ingest[0].url, '/api/v1/analytics/ingest');
            assert.strictEqual(fake.calls.ingest[0].auth, 'Bearer svc-token-1', 'service token presented');
            assert.deepStrictEqual([t.ctx.analytics.stats().captured, t.ctx.analytics.stats().delivered], [1, 1], 'the health request was captured and delivered');
            const wire = JSON.stringify(fake.calls.ingest);
            assert.ok(!wire.includes('127.0.0.1'), 'no raw loopback address in the batch');
            assert.ok(!wire.includes('203.0.113.7'), 'no raw forwarded address in the batch');
            await t.ctx.analytics.stop();
        } finally { await t.close(); await fake.close(); }
    });

    await check('an ingest 401 invalidates the cached service token and the next batch fetches a fresh one', async () => {
        const fake = await startFakeNetwork({ tokens: ['svc-token-1', 'svc-token-2'], rejectToken: 'svc-token-1' });
        const t = await boot({ env: { ANALYTICS_INGEST_URL: `${fake.url}/api/v1/analytics/ingest`, ANALYTICS_VISITOR_KEY: VISITOR_KEY, OV_NETWORK_INTERNAL_URL: fake.url } });
        try {
            assert.strictEqual((await t.get('/api/health')).status, 200);
            await t.ctx.analytics.flush();
            assert.strictEqual(fake.calls.tokens.length, 1, 'first batch used the cached token');
            assert.strictEqual(fake.calls.ingest[0].auth, 'Bearer svc-token-1');
            assert.strictEqual((await t.get('/api/health')).status, 200);
            await t.ctx.analytics.flush();
            assert.strictEqual(fake.calls.tokens.length, 2, 'the 401 invalidated the token cache and refreshed it');
            assert.strictEqual(fake.calls.ingest.at(-1).auth, 'Bearer svc-token-2', 'the next batch presents the fresh token');
            assert.ok(t.ctx.analytics.stats().delivered >= 1, 'the retry with the fresh token is delivered');
            await t.ctx.analytics.stop();
        } finally { await t.close(); await fake.close(); }
        const directCalls = [];
        const direct = createTokenClient({
            tokenUrl: 'http://network.test/oauth/token', clientId: 'work', clientSecret: 'secret', audience: 'openvibe.network', scope: INGEST_SCOPE,
            fetchImpl: async () => {
                directCalls.push(1);
                return new Response(JSON.stringify({ access_token: `t${directCalls.length}`, expires_in: 300 }), { status: 200 });
            },
        });
        assert.strictEqual(await direct.getToken(), 't1');
        assert.strictEqual(await direct.getToken(), 't1', 'cached inside the window');
        direct.invalidate();
        assert.strictEqual(await direct.getToken(), 't2', 'invalidate forces a fresh token');
        assert.strictEqual(directCalls.length, 2);
    });

    await check('server/index.js stops the analytics collector on shutdown', () => {
        const fs = require('fs');
        const path = require('path');
        const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
        assert.match(index, /if \(ctx\.analytics\) await ctx\.analytics\.stop\(\)/, 'graceful stop flushes and stops analytics before closing the store');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
