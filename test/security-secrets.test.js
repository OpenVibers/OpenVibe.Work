'use strict';
/**
 * Nothing secret leaves in a response, the database or a log line (roadmap WS-R task 5). The walk is the shared
 * one (openvibe-sdk/testing crawlRoutes): every mounted route × method, as anonymous, a Network admin and the
 * developer, with real ids and nonsense ones. This file gives it what only Work knows: the app, the people, the ids
 * they own and the secrets each one must never see (the service's own, and the developer's session, notes and
 * saved search for everyone else).
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const { crawlRoutes } = require('openvibe-sdk/testing');
const { boot, check, done } = require('./helpers/boot');
const landing = require('../server/jobs/landing');
const places = require('../server/jobs/places');
const jobTypes = require('../server/jobs/job-types');

const ENV = {
    OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-oauth-client',
    WORK_EVENTS_SECRET: 'sentinel-not-a-secret-events',
    USAJOBS_API_KEY: 'sentinel-not-a-secret-usajobs',
};
const NOTES = 'sentinel-dev-private-notes';
const QUERY = 'sentinelprivatequery';
const NONSENSE = ['nope', "'\"<x>"];
const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    // A stand-in Actor, so the assist routes reach their own handler (with none, they answer 503 by design).
    const actor = { available: true, createTask: async () => ({ id: 'tsk_01JZ0000000000000000000000TK', state: 'queued' }) };
    const t = await boot({ env: ENV, actor });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });
    await t.ctx.ingest.runAll();
    const job = (await t.get('/api/v1/jobs?limit=1')).json().jobs[0];
    const company = ((await t.get('/companies')).text.match(/href="\/companies\/([^"/?]+)"/) || [])[1];
    // Each delete gets its own row, so the routes walked after it still read a real one.
    const saved = async () => (await t.get('/api/v1/saved-searches', { as: dev, json: { q: QUERY }, headers: SAME })).json().id;
    const app = async (title) => {
        const { id } = (await t.get('/api/v1/me/applications', { as: dev, json: { title, company: 'Acme', url: 'https://acme.example/jobs/1' }, headers: SAME })).json();
        const r = await t.get(`/api/v1/me/applications/${id}`, { as: dev, method: 'PATCH', json: { notes: NOTES }, headers: SAME });
        return r.status === 200 && r.json().notes === NOTES ? id : null;
    };
    const ids = { saved: await saved(), savedGone: [await saved(), await saved()], app: await app('Keep'), appGone: [await app('Api'), await app('Page')] };
    assert.ok(job && ids.saved && ids.app && ids.appGone[1], 'the fixtures exist');

    const idFor = (route) => {
        const gone = route.method === 'DELETE' ? 0 : /\/delete$/.test(route.path) ? 1 : -1;
        if (route.path.includes('saved')) return gone < 0 ? ids.saved : ids.savedGone[gone];
        if (route.path.includes('applications')) return gone < 0 ? ids.app : ids.appGone[gone];
        return job.id;
    };
    const field = landing.FIELDS[0].slug;
    const real = { place: places.CITIES[0][0].toLowerCase(), what: field, type: jobTypes.KEYS[0], field, slug: company, namespace: 'work.data_sources', key: 'usajobs_api_key' };
    const cookie = { staff: t.signIn(staff), dev: t.signIn(dev) };
    assert.ok(Object.values(real).every(Boolean), `the company has a real slug: ${JSON.stringify(real)}`);
    const people = { anonymous: null, staff: { cookie: cookie.staff }, dev: { cookie: cookie.dev } };
    const own = { anonymous: {}, staff: { staff_session: cookie.staff.split('=')[1] }, dev: { dev_session: cookie.dev.split('=')[1], dev_notes: NOTES, dev_query: QUERY } };
    const secretsFor = (who) => Object.assign({ ...ENV }, ...Object.entries(own).filter(([k]) => k !== who).map(([, v]) => v));

    await check('every route and method, as three people, with real and nonsense ids: nobody sees what is not theirs', async () => {
        const report = await crawlRoutes(t.app, {
            identities: people,
            fixtures: { params: (name, route) => [name === 'id' ? idFor(route) : real[name], ...NONSENSE], query: 'q=x&code=forged&state=forged&next=%2F' },
            secrets: secretsFor,
            writes: { origin: t.config.baseUrl },
            timeoutMs: 5000,
        });
        report.assert();
        // The real ids were really walked: the developer reads their own application, the admin does not.
        const read = (who) => report.cells.find((c) => c.identity === who && c.method === 'GET' && c.path.startsWith(`/api/v1/me/applications/${ids.app}?`)).status;
        assert.deepStrictEqual([read('dev'), read('staff')], [200, 404]);
        const broken = report.cells.filter((c) => c.outcome !== 'answered' || c.status >= 500 || c.status === 429).map((c) => `${c.identity} ${c.method} ${c.path} ${c.outcome} ${c.status}`);
        assert.deepStrictEqual(broken, [], 'every cell got a whole answer that is not a server error or a rate limit');
        assert.deepStrictEqual(report.cells.filter((c) => c.leaks.length).map((c) => `${c.identity} ${c.method} ${c.path} carries ${c.leaks}`), []);
        process.stdout.write(`  ${report.cells.length} requests: ${report.routes.length} routes as ${report.identities.length} people\n`);
    });

    await check('what the walk cannot see (mounted middleware, unknown paths): no secret either', async () => {
        const extra = [['POST', '/internal/events'], ['GET', '/internal/config/work.data_sources'], ['GET', '/api/nope'], ['GET', '/nope'], ['GET', '/.env'], ['GET', '/api/%']];
        for (const [method, p] of extra) {
            for (const [who, as] of [['anonymous', null], ['dev', dev]]) {
                const r = await t.get(p, { method, ...(as ? { as } : {}), ...(method === 'POST' ? { json: {} } : {}) });
                const seen = r.text + JSON.stringify([...r.headers]);
                for (const [k, v] of Object.entries(secretsFor(who))) assert.ok(!seen.includes(v), `${who} ${method} ${p} carries ${k}`);
            }
        }
    });

    await check('the database and the captured log lines carry none of the service secrets', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(ENV)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
