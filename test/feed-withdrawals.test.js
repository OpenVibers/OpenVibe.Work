'use strict';
/**
 * Explicit feed withdrawals and restoration (Work#490 FIX): a listing previously served by
 * GET /api/v1/feed/public that later expires or is removed is returned in `withdrawn` so Network removes its publicly
 * stored card — including the oldest/newest edge, the last item, an empty feed, rows beyond the current page limit and
 * conditional ETag/304 refreshes. Still-live history outside the page limit is never withdrawn, a restored listing
 * outside the page returns in `restored` at its original timestamp, and a failing store answers 503 without dropping
 * tracked rows.
 */
const assert = require('assert');
const { normaliseItem } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');

const ORIGIN = 'https://openvibe.work';
const jid = (n) => `job_${String(n).padStart(26, '0')}`;
const ids = (list) => list.map((entry) => entry.id).sort();
const withType = (list) => list.map((entry) => ({ id: entry.id, type: 'job' }));

(async () => {
    const t = await boot();
    const db = t.ctx.s.db;
    const reset = async () => {
        await db.query('DELETE FROM work_feed_publications');
        await db.query('DELETE FROM work_listings');
    };
    const add = async (n, title, publishedAt, { company = 'Company', salary = '€120,000' } = {}) => {
        const id = jid(n);
        await db.query(
            `INSERT INTO work_listings
                (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt,
                 search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
             VALUES ($1, 'remotive', $2, $3, $4, $5, 'Berlin', true, '', 'full_time', $6, 'Build reliable things.',
                     $7, $8, $8, $8, $8, $8, false)`,
            [id, `feed-withdrawal-${n}`, `https://remotive.com/jobs/${n}`, title, company, salary,
                `${title} ${company}`.toLowerCase(), publishedAt]);
        return id;
    };
    const feed = async (limit = 50, headers = {}) => await t.get(`/api/v1/feed/public?limit=${limit}`, { headers });

    try {
        await check('expired oldest, middle, newest and final job withdraw at every position, ending empty', async () => {
            await reset();
            const oldest = await add(1, 'Oldest Withdrawal Role', '2026-12-01T08:00:00.000Z', { company: 'Oldest Co' });
            const middle = await add(2, 'Middle Withdrawal Role', '2026-12-02T10:00:00.000Z', { company: 'Middle Co' });
            const newest = await add(3, 'Newest Withdrawal Role', '2026-12-03T12:00:00.000Z', { company: 'Newest Co' });

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);

            // Expire the oldest item (the oldest edge): it is explicitly withdrawn while the rest stay listed.
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [oldest]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle]);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: oldest, type: 'job' }]);
            for (const gone of ['Oldest Withdrawal Role', 'Oldest Co']) assert.ok(!r.text.includes(gone), `${gone} must not leak from items or withdrawn`);
            assert.deepStrictEqual(Object.keys(r.json().withdrawn[0]).sort(), ['id', 'type']);

            // Expire the newest item, then the last survivor: every position leaves and the empty feed still withdraws.
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [newest]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [middle]);
            assert.deepStrictEqual(ids(r.json().withdrawn), ids(withType([{ id: oldest }, { id: newest }])));
            assert.deepStrictEqual(r.json().withdrawn, [{ id: oldest, type: 'job' }, { id: newest, type: 'job' }]);

            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [middle]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            const empty = r.json();
            assert.deepStrictEqual(empty.items, [], 'the feed is empty after every job expires');
            assert.deepStrictEqual(empty.withdrawn, [{ id: oldest, type: 'job' }, { id: middle, type: 'job' }, { id: newest, type: 'job' }]);
            assert.deepStrictEqual(empty.restored, []);
            for (const gone of ['Oldest Withdrawal Role', 'Middle Withdrawal Role', 'Newest Withdrawal Role', '€120,000']) {
                assert.ok(!r.text.includes(gone), `${gone} must not leak from the empty withdrawal response`);
            }
        });

        await check('ETag/304 refresh, live history outside the page limit and restoration outside the page', async () => {
            await reset();
            const oldest = await add(1, 'Older live Role', '2026-12-01T08:00:00.000Z', { company: 'Older Co', salary: '€90,000' });
            const middle = await add(2, 'Middle restored Role', '2026-12-02T10:00:00.000Z', { company: 'Middle Co', salary: '€110,000' });
            const newest = await add(3, 'Newest live Role', '2026-12-03T12:00:00.000Z', { company: 'Newest Co', salary: '€130,000' });

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);

            // A narrower page drops the older two from items, but they are active history and stay untouched.
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);
            const beforeExpiryTag = r.headers.get('etag');

            // Expire the middle item while it is outside the limit=1 page: it is still explicitly withdrawn, and the
            // older active history outside the page is not.
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [middle]);
            const changed = await feed(1, { 'If-None-Match': beforeExpiryTag });
            assert.strictEqual(changed.status, 200, 'withdrawal changes the ETag; old conditional request is not 304');
            assert.deepStrictEqual(changed.json().items.map((i) => i.id), [newest]);
            assert.deepStrictEqual(changed.json().withdrawn, [{ id: middle, type: 'job' }]);
            assert.deepStrictEqual(changed.json().restored, []);
            const afterExpiryTag = changed.headers.get('etag');
            assert.notStrictEqual(afterExpiryTag, beforeExpiryTag);
            assert.strictEqual((await feed(1, { 'If-None-Match': afterExpiryTag })).status, 304, 'unchanged withdrawal response answers 304');

            // Restore the middle item while outside the page: it arrives in `restored` with its original timestamp and
            // stable full card text, and leaves `withdrawn`; the old active history outside the page stays untouched.
            await db.query('UPDATE work_listings SET expired = false WHERE id = $1', [middle]);
            const restoredResponse = await feed(1);
            assert.strictEqual(restoredResponse.status, 200, restoredResponse.text);
            const restoredBody = restoredResponse.json();
            assert.deepStrictEqual(restoredBody.items.map((i) => i.id), [newest]);
            assert.deepStrictEqual(restoredBody.withdrawn, []);
            assert.strictEqual(restoredBody.restored.length, 1);
            const restoredItem = restoredBody.restored[0];
            assert.strictEqual(restoredItem.id, middle);
            assert.strictEqual(restoredItem.type, 'job');
            assert.strictEqual(restoredItem.kind, 'work');
            assert.strictEqual(restoredItem.title, 'Middle restored Role');
            assert.strictEqual(restoredItem.at, '2026-12-02T10:00:00.000Z', 'restored row keeps its original publication timestamp');
            assert.strictEqual(restoredItem.url, `${ORIGIN}/jobs/${encodeURIComponent(middle)}`);
            assert.ok(restoredItem.text.includes('Middle Co'));
            assert.ok(restoredItem.text.includes('€110,000'), 'restored card keeps the salary');
            assert.deepStrictEqual(normaliseItem(restoredItem, { origin: ORIGIN }), restoredItem);
            assert.deepStrictEqual(restoredBody.items.map((i) => i.id), [newest]);
            assert.ok(!restoredResponse.text.includes('Older live Role'), 'still-active history outside the page is not restored again');
            const restoredTag = restoredResponse.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': restoredTag })).status, 304, 'the restored response is stable behind ETag/304');

            // Widening the page serves the restored row inside items (original position) and clears restored; narrowing
            // again keeps the still-active history without withdrawing or re-announcing it.
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest]);
            assert.deepStrictEqual(r.json().withdrawn, [], 'still-active history outside the page is never withdrawn');
            assert.deepStrictEqual(r.json().restored, [], 'already-served active history is not announced as restored again');
        });

        await check('legacy listings never served by the feed are withdrawn and restored explicitly', async () => {
            await reset();
            const live = await add(1, 'Legacy live Role', '2026-12-03T12:00:00.000Z');
            const legacy = await add(2, 'Legacy expired Role', '2026-12-01T08:00:00.000Z');
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [legacy]);
            let r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [live]);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: legacy, type: 'job' }], 'an expired pre-cutover listing is withdrawn even though this feed never served it');
            assert.deepStrictEqual(r.json().restored, []);
            await db.query('UPDATE work_listings SET expired = false WHERE id = $1', [legacy]);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [live]);
            assert.deepStrictEqual(r.json().withdrawn, [], 'the restored legacy row leaves withdrawn');
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [legacy], 'a live legacy row outside the page is restored explicitly');
            assert.strictEqual(r.json().restored[0].at, '2026-12-01T08:00:00.000Z');
        });

        await check('a removed listing is withdrawn and a failing store answers 503 without dropping tracked rows', async () => {
            await reset();
            const oldest = await add(1, 'Removed Role', '2026-12-01T08:00:00.000Z');
            const newest = await add(2, 'Survivor Role', '2026-12-02T08:00:00.000Z');
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, oldest]);
            await db.query('DELETE FROM work_listings WHERE id = $1', [oldest]);

            const many = db.many;
            db.many = async () => { throw new Error('feed store unavailable'); };
            try {
                const failed = await feed(50);
                assert.strictEqual(failed.status, 503, failed.text);
                assert.strictEqual(failed.json().code, 'feed.unavailable');
                assert.strictEqual(failed.headers.get('cache-control'), 'no-store');
                assert.strictEqual(failed.headers.get('access-control-allow-origin'), '*');
            } finally {
                db.many = many;
            }
            // Recovery still serves the survivor and withdraws the deleted listing (the failed transaction did not
            // forget the tracked row or advance anything).
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest]);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: oldest, type: 'job' }]);
            assert.deepStrictEqual(r.json().restored, []);
            const tracked = await db.many('SELECT source_id, withdrawn FROM work_feed_publications ORDER BY source_id');
            assert.deepStrictEqual(tracked.map((row) => [row.source_id, row.withdrawn]), [[oldest, true], [newest, false]]);
        });
    } finally {
        await t.close();
    }
    done();
})();
