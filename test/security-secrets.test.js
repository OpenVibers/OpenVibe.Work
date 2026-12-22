'use strict';
/**
 * The service's own secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). Its environment holds one: its Network OAuth client secret, a sentinel here. Every route
 * the booted app has (listed from Express's router stack) is requested as anonymous, a signed-in person and a Network
 * admin with real and nonsense ids, plus the sign-in callback with a forged code (it posts the client secret to
 * Network), unknown paths and every write route with a broken and a well-formed body. No body or header may carry it, nor may the
 * database or the captured log lines.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');
const { crawlWrites, getPaths, crawl, listRoutes, expand, leaks, nextAddress, BROKEN, WELL_FORMED } = require('./security-crawl');
/** The app's own refusals: the answers that turn a write away before the handler that would have done the work. */
const REFUSALS = ['token.required', 'capability.denied', 'request.malformed_json', 'work.not_found', 'work.internal_only'];
/** The write routes the app mounts on a path: the SDK's account-events consumer is middleware, so the
 *  route list cannot see it, and the matrix asks it explicitly. */
const MOUNTED = [{ method: 'post', path: '/internal/events' }];

const SECRETS = { OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-oauth-client' };

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.work';

(async () => {
    const t = await boot({ env: SECRETS });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });

    await check('every GET route, as three people, with real and nonsense ids: no sentinel', async () => {
        const nonsense = ['nope', "'\"<x>", 'x'.repeat(300)];
        const values = () => ['work-id', ...nonsense];
        const paths = getPaths(capturedApp, values, {
            query: 'q=x&code=forged&state=forged&next=%2F',
            extra: ['/api/health', '/api/ready', '/metrics', '/release.json', '/auth/callback?code=forged&state=forged', '/callback?code=forged&state=forged', '/api/nope', '/nope', '/.env', '/api/%'],
        });
        const r = await crawl(t, paths, { anonymous: null, dev, staff }, () => SECRETS);
        const matrix = paths.length * Object.keys({ anonymous: null, dev, staff }).length;
        assert.equal(r.asked, matrix, "every path was asked as every person (" + r.asked + " of " + matrix + ")");
        assert.equal(r.answered, matrix, "every request got a response (" + r.answered + " of " + matrix + ")");
        assert.deepStrictEqual(r.missed, [], "every request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + matrix + " requests: " + paths.length + " paths as " + Object.keys({ anonymous: null, dev, staff }).length + " people\n");
        assert.ok(r.answered >= paths.length * 2, `${r.answered} answers`);
        assert.deepStrictEqual(r.found, []);
    });

    await check('every write route, broken and well-formed, anonymous and as the developer: no sentinel in the answer', async () => {
        const people = { anonymous: null, dev };
        // Both bodies: the parser's refusal and the handler's own answer are two cases, and the matrix counts
        // them apart, so a crawl that asked one body only was never the matrix it claimed to be.
        const r = await crawlWrites(t, capturedApp, () => ['x'], people, SECRETS, { origin: ORIGIN, bodies: [BROKEN, WELL_FORMED], boundaryCodes: REFUSALS, extra: MOUNTED });
        // The matrix is counted, not assumed: every write route and path of the app was asked, as every
        // person, each request with its own address, and each one must have reached the app.
        const writePairs = [];
        for (const route of listRoutes(capturedApp)) {
            for (const method of route.methods.filter((m) => ["post", "put", "patch", "delete"].includes(m))) {
                for (const p of expand(route.path, () => ['x'])) writePairs.push(method + " " + p);
            }
        }
        // The SDK's account-events consumer is mounted by the app on a path, so the route list sees it as
        // middleware and not as a route: the matrix asks it explicitly, as the POST it is.
        for (const e of MOUNTED) writePairs.push(e.method + " " + e.path);
        assert.equal(r.expected, writePairs.length * Object.keys(people).length * 2, "every write route and path of the app is in the matrix, with both bodies (" + r.expected + " of " + writePairs.length + " x " + Object.keys(people).length + " x 2)");
        assert.equal(r.asked, r.expected, "every write route and path was asked as every person (" + r.asked + " of " + r.expected + ")");
        assert.equal(r.answered, r.expected, "every write request got a response (" + r.answered + " of " + r.expected + ")");
        assert.deepStrictEqual(r.missed, [], "every write request reached the app and its answer could be read: " + r.missed.join(", "));
        // The route's own answer, not the first-party guard's: a write the share router's CSRF guard refuses
        // never reached the route, so that answer is not the route's response.
        assert.deepStrictEqual(r.guarded, [], "every write reached the route's own answer: " + r.guarded.join(", "));
        // Which handler answered: no write was turned away by a first-party guard (the share router's CSRF
        // guard in front of the routes, or the service's own cross-site refusal), so every write that was answered
        // reached the route's own answer; and the answers are counted by their code, so the handler is named.
        assert.ok(Object.keys(r.codes).length, "the answers are named by the code of the handler that answered (" + JSON.stringify(r.codes) + ")");
        // The two body cases are counted apart, and every route inside each of them is named: a route that was
        // turned away before its handler is boundary coverage, and the claim of coverage says which ones those are.
        assert.equal(r.cases.length, 2, "the two body cases are counted apart");
        const [broken, wellFormed] = r.cases;
        assert.equal(broken.expected, r.expected / 2, "the broken body was asked every write route and path, as every person");
        assert.equal(wellFormed.expected, r.expected / 2, "and so was the well-formed one");
        // The broken body: no API write reached a handler - the parser refused it before the route saw it.
        for (const [route, v] of Object.entries(broken.routes)) {
            if (!route.includes(' /api/')) continue;
            assert.strictEqual(v.own, 0, "the broken body never reached the handler: " + route);
            for (const code of Object.keys(v.codes)) assert.ok(REFUSALS.includes(code), "the broken body was refused by a named refusal (" + code + "): " + route);
        }
        // The well-formed body: every API write reached its own handler. The internal routes are for internal
        // callers only, and the rest are the app's own pages, which answer a sign-in or a refusal.
        for (const [route, v] of Object.entries(wellFormed.routes)) {
            if (!route.includes(' /api/')) continue;
            assert.ok(v.own > 0, "the API write reached its own handler: " + route + " " + JSON.stringify(v.codes));
        }
        // The SDK's mounted account-events route is a write route of the app: the matrix asks it, and its own
        // refusal - it is for internal callers only - answers it in both body cases.
        for (const c of [broken, wellFormed]) {
            const v = c.routes['POST /internal/events'];
            assert.ok(v, "the mounted account-events route is in the matrix (" + c.body + ")");
            assert.strictEqual(v.own, 0, "the internal route never reaches a handler of its own: " + c.body);
            assert.ok(v.codes['work.internal_only'], "and it answers its own refusal: " + c.body + " " + JSON.stringify(v.codes));
        }
        // A server error is not coverage: no write the app can read may be answered with one, whether the
        // route was reached or not.
        for (const [route, v] of Object.entries(wellFormed.routes)) {
            for (const status of Object.keys(v.statuses)) assert.ok(Number(status) < 500, "the write was answered with a server error (" + status + "): " + route);
        }
        // Every write that reached no handler is one the app refuses by name (the internal route, the API's own
        // not-found answer) or by shape (a page that answers a sign-in or a refusal, with no code of its own).
        const uncovered = Object.entries(wellFormed.routes).filter(([, v]) => !v.own).map(([route, v]) => ({ route, codes: Object.keys(v.codes), statuses: Object.keys(v.statuses) }));
        for (const u of uncovered) {
            // A refusal is a refusal, but a broken one is not: an answer with a server error means the app
            // failed, not that it turned the request away, so it fails the claim.
            for (const status of u.statuses) assert.ok(Number(status) < 500, "the write was answered with a server error (" + status + "): " + u.route);
            if (u.codes.length) {
                for (const code of u.codes) assert.ok(REFUSALS.includes(code), "the refusal is one the app names (" + code + "): " + u.route);
            } else {
                assert.ok(/ \/(auth\/|release-metrics|saved|applications|jobs)/.test(u.route), "the write that reached no route is one the app serves for another shape: " + u.route);
            }
        }
        // and the positive evidence: the well-formed body reached the handlers.
        assert.ok(wellFormed.own > 0, "the well-formed body reached the handlers (" + wellFormed.own + " of " + wellFormed.expected + ")");
        process.stdout.write("  " + r.asked + " write requests: " + writePairs.length + " write routes and paths as " + Object.keys(people).length + " people, with both bodies; the answers by code: " + JSON.stringify(r.codes) + "\n");
        assert.deepStrictEqual(r.found, []);
    });

    await check('the database and the captured log lines carry no sentinel', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(SECRETS)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
