'use strict';
/**
 * The public network feed source (openvibe-shared/feed-source, plan 10c): Work's newest public, non-expired
 * listings at GET /api/v1/feed/public, in the feed.item@1 shape Network's site-feeds reads from every open site.
 *
 * Listings are seeded through the real Remotive ingest stand-in (test/helpers/boards.js), plus a store edit for the
 * expired and hostile-markup cases, so what the feed serves is what Work really stored.
 */
const assert = require('assert');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');

const ORIGIN = 'https://openvibe.work';
const HOSTILE_SOURCE_ID = '1900999';

(async () => {
    const t = await boot();
    try {
        await check('empty store: an empty public feed with the shared envelope and headers', async () => {
            const r = await t.get(FEED_PATH);
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.deepStrictEqual(Object.keys(body).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.strictEqual(body.site, 'work');
            assert.strictEqual(body.site_name, 'Work');
            assert.deepStrictEqual(body.items, []);
            assert.deepStrictEqual(body.withdrawn, []);
            assert.deepStrictEqual(body.restored, []);
            assert.ok(Number.isFinite(Date.parse(body.generated_at)), 'generated_at is an instant');
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
            assert.ok(r.headers.get('etag'));
        });

        t.boards.add('remotive', {
            id: Number(HOSTILE_SOURCE_ID), url: 'https://remotive.com/remote-jobs/software-dev/hostile-1900999',
            title: 'Hostile <script>alert("xss")</script> Role', company_name: 'Escaped & Co',
            category: 'Software Development', tags: ['node'], job_type: 'full_time',
            publication_date: '2026-10-04T10:00:00Z', candidate_required_location: 'Remote', salary: '',
            description: '<p>Build safe feeds.</p><script>window.__pwned = true</script><p>Keep <b>plain</b> text.</p>',
        });
        t.boards.add('remotive', {
            id: 1901000, url: 'https://remotive.com/remote-jobs/software-dev/expired-1901000',
            title: 'Expired Secret Role', company_name: 'Gone Ltd',
            category: 'Software Development', tags: [], job_type: 'full_time',
            publication_date: '2026-10-05T10:00:00Z', candidate_required_location: 'Berlin', salary: '',
            description: '<p>Never listed.</p>',
        });
        t.boards.add('remotive', {
            id: 1901001, url: 'https://remotive.com/remote-jobs/software-dev/staff-platform-engineer-1901001',
            title: 'Staff Platform Engineer', company_name: 'Northwind Labs',
            category: 'Software Development', tags: ['platform'], job_type: 'permanent, full_time',
            publication_date: '2026-10-06T10:00:00Z', candidate_required_location: 'Berlin, Germany', salary: '€90,000 – €110,000',
            description: '<p>Own the release pipeline.</p>',
        });
        await t.ctx.ingest.runAll();
        await t.ctx.s.db.query("UPDATE work_listings SET expired = true WHERE title = 'Expired Secret Role'");
        await t.ctx.s.db.query(
            'UPDATE work_listings SET excerpt = $1 WHERE source = $2 AND source_id = $3',
            ['<script>window.__pwned = true</script>Build <b>safe</b> feeds &amp; tools.', 'remotive', HOSTILE_SOURCE_ID]);
        const hostileRow = await t.ctx.s.db.maybe(
            'SELECT id, title, excerpt FROM work_listings WHERE source = $1 AND source_id = $2', ['remotive', HOSTILE_SOURCE_ID]);
        assert.ok(hostileRow && hostileRow.title.includes('<script>') && hostileRow.excerpt.includes('<script>'),
            'the fixture must carry hostile markup in the stored row');
        const hostileId = hostileRow.id;

        let feedIds = [];

        await check('newest public non-expired listings as feed.item@1, in /api/v1/jobs order', async () => {
            const r = await t.get(`${FEED_PATH}?limit=100`);
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.deepStrictEqual(Object.keys(body).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.strictEqual(body.site, 'work');
            assert.strictEqual(body.site_name, 'Work');
            const expiredRow = await t.ctx.s.db.maybe("SELECT id FROM work_listings WHERE title = 'Expired Secret Role'");
            assert.deepStrictEqual(body.withdrawn, [{ id: expiredRow.id, type: 'job' }], 'expired legacy-only listings are explicitly withdrawn');
            assert.deepStrictEqual(body.restored, []);
            assert.match(body.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            assert.strictEqual(body.items.length, 5, 'the three fixtures, the hostile listing and the newest; not the expired one');
            const jobs = (await t.get('/api/v1/jobs?limit=100')).json().jobs;
            assert.deepStrictEqual(body.items.map((i) => i.id), jobs.map((j) => j.id), 'same deterministic newest-first order as /api/v1/jobs');
            assert.ok(!body.items.some((i) => i.title.includes('Expired Secret Role')), 'expired listings stay out');
            feedIds = body.items.map((i) => i.id);

            for (const item of body.items) {
                assert.deepStrictEqual(Object.keys(item).sort(), ['at', 'id', 'kind', 'text', 'title', 'type', 'url']);
                assert.strictEqual(item.type, 'job');
                assert.strictEqual(item.kind, 'work');
                assert.match(item.id, /^job_[0-9a-z]{26}$/);
                assert.strictEqual(item.url, `${ORIGIN}/jobs/${encodeURIComponent(item.id)}`);
                assert.ok(item.title.length > 0 && item.title.length <= 300);
                assert.ok(item.text.length > 0 && item.text.length <= 500);
                assert.ok(Number.isFinite(Date.parse(item.at)));
                assert.strictEqual(item.at, new Date(item.at).toISOString());
                assert.ok(!('actor' in item) && !('picture' in item) && !('visibility' in item));
                assert.deepStrictEqual(normaliseItem(item, { origin: ORIGIN }), item, 'the item is what Network normaliseItem accepts');
            }
            for (const key of ['source_id', 'search_text', 'fetched_at', 'last_seen_at', 'expired', 'subject', 'saved_searches', 'applications']) {
                assert.ok(!r.text.includes(`"${key}"`), `${key} must not leak into the public feed`);
            }

            const newest = body.items[0];
            assert.strictEqual(newest.title, 'Staff Platform Engineer');
            assert.ok(newest.text.includes('Northwind Labs'));
            assert.ok(newest.text.includes('Berlin, Germany'));
            assert.ok(newest.text.includes('Remote'));
            assert.ok(newest.text.includes('Permanent'));
            assert.ok(newest.text.includes('€90,000'));
            assert.ok(newest.text.includes('Own the release pipeline.'));

            const hostile = body.items.find((i) => i.id === hostileId);
            assert.ok(hostile, 'the hostile listing is present');
            assert.strictEqual(hostile.title, 'Hostile Role', 'script content is stripped from the title');
            assert.ok(hostile.text.includes('Escaped & Co'));
            assert.ok(hostile.text.includes('Build safe feeds & tools.'), 'stored excerpt is cleaned to plain text');
            assert.ok(!/<script|window\.__pwned|onerror=|<\/?[a-z][^>]*>/i.test(`${hostile.title} ${hostile.text}`), 'no raw HTML or script survives');
        });

        await check('limit is respected and bad or oversized values clamp', async () => {
            const bodyOf = async (q) => {
                const r = await t.get(`${FEED_PATH}${q}`);
                assert.strictEqual(r.status, 200, r.text);
                return r.json();
            };
            const two = await bodyOf('?limit=2');
            assert.deepStrictEqual(Object.keys(two).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.deepStrictEqual(two.items.map((i) => i.id), feedIds.slice(0, 2));
            assert.deepStrictEqual((await bodyOf('?limit=0')).items.map((i) => i.id), feedIds.slice(0, 1));
            assert.deepStrictEqual((await bodyOf('?limit=-5')).items.map((i) => i.id), feedIds.slice(0, 1));
            assert.deepStrictEqual((await bodyOf('?limit=9999')).items.map((i) => i.id), feedIds);
            assert.deepStrictEqual((await bodyOf('?limit=nonsense')).items.map((i) => i.id), feedIds);
        });

        await check('CORS *, 60-second cache, ETag and If-None-Match 304', async () => {
            const r = await t.get(`${FEED_PATH}?limit=2`);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
            assert.match(r.headers.get('content-type'), /^application\/json; charset=utf-8$/i);
            assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
            const etag = r.headers.get('etag');
            assert.ok(etag && /^"[A-Za-z0-9_-]+"$/.test(etag), `unexpected etag ${etag}`);
            const again = await t.get(`${FEED_PATH}?limit=2`);
            assert.strictEqual(again.headers.get('etag'), etag, 'stable ETag between identical calls');
            const cached = await t.get(`${FEED_PATH}?limit=2`, { headers: { 'if-none-match': etag } });
            assert.strictEqual(cached.status, 304);
            assert.strictEqual(cached.text, '');
            assert.strictEqual((await t.get(`${FEED_PATH}?limit=2`, { headers: { 'if-none-match': `W/${etag}` } })).status, 304);
            assert.strictEqual((await t.get(`${FEED_PATH}?limit=2`, { headers: { 'if-none-match': '"stale"' } })).status, 200);
        });

        await check('invalid dates are skipped and a missing posted_at falls back to first_seen_at', async () => {
            const goodId = `job_${'0'.repeat(25)}2`;
            const badId = `job_${'0'.repeat(25)}1`;
            const insert = `INSERT INTO work_listings
                (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt, search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
                VALUES ($1, 'remotive', $2, $3, $4, 'Date Co', 'Remote', true, '', 'full_time', '', $5, $6, $7, $8, $8, $9, $8, false)`;
            await t.ctx.s.db.query(insert, [
                goodId, 'feed-date-good', 'https://remotive.com/jobs/feed-date-good', 'First Seen Role', 'Dated by first sight.',
                'first seen role', null, '2026-10-08T08:00:00.000Z', '2026-10-08T08:00:00.000Z',
            ]);
            await t.ctx.s.db.query(insert, [
                badId, 'feed-date-bad', 'https://remotive.com/jobs/feed-date-bad', 'Bad Date Role', 'No usable date.',
                'bad date role', 'not-a-date', '2026-10-09T08:00:00.000Z', 'not-a-date',
            ]);
            try {
                const r = await t.get(`${FEED_PATH}?limit=100`);
                assert.strictEqual(r.status, 200, r.text);
                const items = r.json().items;
                const good = items.find((i) => i.id === goodId);
                assert.ok(good, 'a listing without posted_at should use first_seen_at');
                assert.strictEqual(good.at, '2026-10-08T08:00:00.000Z');
                assert.ok(!items.some((i) => i.id === badId), 'a listing with no valid date should be skipped');
                for (const item of items) assert.deepStrictEqual(normaliseItem(item, { origin: ORIGIN }), item);
            } finally {
                await t.ctx.s.db.query('DELETE FROM work_listings WHERE source_id IN ($1, $2)', ['feed-date-good', 'feed-date-bad']);
            }
        });

        await check('a failing store answers 503 feed.unavailable instead of crashing', async () => {
            // Break the list read itself rather than renaming the table: hosted Postgres runs tests as a role that
            // does not own work_listings, so DDL fails before the route is reached. The handler must turn a store
            // rejection into the feed handler's 503 contract.
            const many = t.ctx.s.db.many;
            t.ctx.s.db.many = async () => { throw new Error('feed store unavailable'); };
            try {
                const r = await t.get(FEED_PATH);
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.json().code, 'feed.unavailable');
                assert.strictEqual(r.headers.get('cache-control'), 'no-store');
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            } finally {
                t.ctx.s.db.many = many;
            }
            const recovered = await t.get(FEED_PATH);
            assert.strictEqual(recovered.status, 200, recovered.text);
            assert.ok(Array.isArray(recovered.json().items), 'the feed recovers once the store answers again');
        });
    } finally { await t.close(); }
    done();
})();
