'use strict';
// The write half of the crawler, on its own: a write request that never reached the app is not coverage, and
// every write request carries the app's own Origin - as every person, with a broken body and with a well-formed
// one - so the routes that answer an origin differently are really reached.
const assert = require('assert');
const { crawlWrites, BROKEN, WELL_FORMED, GUARD_CODES } = require('./security-crawl');

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.work';
/** An app with one route that has a parameter: the crawler needs its router stack. */
const APP = { _router: { stack: [{ route: { path: '/thing/:id', methods: { get: true, post: true } } }] } };

(async () => {
    // A write request that never reached the app is not coverage.
    const dead = { get: async () => { throw new Error('the socket died before the answer'); } };
    const missed = await crawlWrites(dead, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN });
    assert.equal(missed.asked, 2, 'both requests were asked');
    assert.equal(missed.answered, 0, 'neither one got an answer');
    assert.equal(missed.missed.length, 2, 'both are listed as missed');

    // A write request that got an answer is coverage.
    const alive = { get: async () => ({ status: 200, text: 'ok', headers: {} }) };
    const answered = await crawlWrites(alive, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN });
    assert.equal(answered.answered, answered.expected, 'every request got an answer');
    assert.deepStrictEqual(answered.missed, [], 'none of them is missed');

    // Every write request carries the app origin, as every person and with both bodies.
    const sent = [];
    const t = { get: async (path, o = {}) => { sent.push({ who: o.as ? 'author' : 'anonymous', body: o.body, origin: (o.headers || {}).origin, marker: (o.headers || {})['sec-fetch-site'] }); return { status: 200, text: 'ok', headers: {} }; } };
    for (const body of [BROKEN, WELL_FORMED]) {
        await crawlWrites(t, APP, () => ['x'], { anonymous: null, author: 'A' }, {}, { body, origin: ORIGIN });
    }
    assert.equal(sent.length, 4, 'the write route and path, as two people, with two bodies');
    for (const who of ['anonymous', 'author']) {
        for (const body of [BROKEN, WELL_FORMED]) {
            const one = sent.find((s) => s.who === who && s.body === body);
            assert.ok(one, `the request as ${who} with ${body === BROKEN ? 'a broken' : 'a well-formed'} body was made`);
            assert.equal(one.origin, ORIGIN, 'and it carries the app origin');
            // The same-site marker is what lets the write reach the route's own authorization: the share
            // router's CSRF guard answers 403 `share.csrf` for a cookie-authenticated write without it.
            assert.equal(one.marker, 'same-origin', 'and it carries the browser same-site marker');
        }
    }

    // Both bodies in one crawl: the matrix counts them apart, and the answers are named by their code.
    const both = await crawlWrites(alive, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { bodies: [BROKEN, WELL_FORMED], origin: ORIGIN });
    assert.equal(both.expected, 4, 'the write route and path, as two people, with two bodies');
    assert.equal(both.asked, 4, 'every one of them was asked');
    assert.deepStrictEqual(both.guarded, [], 'no write was answered by the first-party guard');
    // The two cases are counted apart, and each route inside each of them is named: a route that reached its
    // own handler is told from one that was turned away before it.
    assert.equal(both.cases.length, 2, 'the two body cases are counted apart');
    for (const rec of both.cases) {
        assert.equal(rec.expected, both.expected / 2, 'each case asked every write route and path, as every person');
        assert.equal(rec.answered, rec.expected, 'every request of the case got an answer');
        assert.equal(rec.own, rec.expected, 'every write of the case reached its own handler');
        assert.equal(rec.boundary, 0, 'and none of them was turned away before it');
    }
    assert.deepStrictEqual(both.cases.map((c) => c.body), [BROKEN, WELL_FORMED], 'the cases are the bodies, in order');

    // An answer with no code is not the route's own answer unless it is a success: a page that answers a
    // sign-in or a refusal is a refusal in front of the handler, and a page that answers its own work is not.
    const refused = await crawlWrites({ get: async () => ({ status: 403, text: '<!doctype html><p>Refused</p>', headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(refused.cases[0].own, 0, 'a refusal page with no code is not the route\'s own answer');
    assert.equal(refused.cases[0].boundary, refused.cases[0].expected, 'every one of them is boundary coverage');
    const worked = await crawlWrites({ get: async () => ({ status: 200, text: '<!doctype html><p>Saved</p>', headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(worked.cases[0].own, worked.cases[0].expected, 'a page that answers its own work is the route\'s own answer');

    // The fixture that only gets an early response fails the claim: the route's own answer is not there, and
    // the app's not-found answer is a refusal in front of the handler, not the route's answer.
    const early = await crawlWrites({ get: async () => ({ status: 404, text: JSON.stringify({ code: 'work.not_found' }), headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN, boundaryCodes: ['work.not_found'] });
    assert.strictEqual(early.cases[0].routes['POST /thing/x'].own, 0, 'a route that only gets the app\'s not-found answer reached no handler');
    assert.equal(early.cases[0].boundary, early.cases[0].expected, 'and every answer is boundary coverage');
    assert.deepStrictEqual(Object.keys(early.cases[0].codes), ['work.not_found'], 'and the refusal is named');

    // A server error is not the route's own answer either: it is a refusal, and the mounted test fails a
    // route that answers only with server errors, with a code or without one.
    const broken = await crawlWrites({ get: async () => ({ status: 500, text: '<!doctype html><p>Error</p>', headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(broken.cases[0].own, 0, 'a server error is not the route\'s own answer');
    assert.equal(broken.cases[0].error, broken.cases[0].expected, "it is the app's error, not a refusal");

    // A write answered by a first-party guard is listed: that answer is not the route's own.
    for (const guard of GUARD_CODES) {
        const guarded = await crawlWrites({ get: async () => ({ status: 403, text: JSON.stringify({ code: guard }), headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [BROKEN, WELL_FORMED], origin: ORIGIN });
        assert.equal(guarded.guarded.length, guarded.expected, 'every write was answered by ' + guard + ' and is listed (' + guarded.guarded.length + ' of ' + guarded.expected + ')');
        assert.deepStrictEqual(guarded.codes, { [guard]: guarded.expected }, 'the answers are counted by their code');
    }

    // A server failure is never the route's own answer, not even when it carries the app's own code: the
    // app's coded answers are its own (route.not_found, rate_limited) and its server error is its own
    // (internal.error), and a server error fails the claim instead of counting as coverage.
    const coded = await crawlWrites({ get: async () => ({ status: 500, text: JSON.stringify({ code: 'internal.error' }) }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(coded.cases[0].own, 0, "a coded server error is not the route's own answer");
    assert.equal(coded.cases[0].error, 1, "and it is counted as the app's server error");
    const limited = await crawlWrites({ get: async () => ({ status: 429, text: JSON.stringify({ code: 'rate_limited' }) }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN, boundaryCodes: ['rate_limited'] });
    assert.equal(limited.cases[0].own, 0, "the app's own rate limit is a refusal, not the route's answer");
    assert.deepStrictEqual(Object.keys(limited.cases[0].codes), ['rate_limited'], 'and it is named');

    // A write crawl without the app origin does not run at all.
    let thrown = null;
    try { await crawlWrites(alive, APP, () => ['x'], { anonymous: null }, {}, {}); } catch (e) { thrown = e; }
    assert.ok(thrown, 'the crawl refused to run without the origin');
    assert.ok(/origin/i.test(String(thrown.message)), 'and it says why');

    console.log('security-crawl-writes: the write half asks, counts and carries the origin and the same-site marker');
})().catch((e) => { console.error(e); process.exit(1); });
