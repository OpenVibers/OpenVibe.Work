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
const store = require('../server/jobs/store');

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
            assert.ok(restoredItem.text.includes('Salary: €110,000'), 'the restored card says the figure is the pay');
            assert.ok(restoredItem.text.endsWith('Listing from Remotive'), 'the restored card names its board, as a served one does');
            assert.deepStrictEqual(normaliseItem(restoredItem, { origin: ORIGIN }), restoredItem);
            assert.deepStrictEqual(restoredBody.items.map((i) => i.id), [newest]);
            assert.ok(!restoredResponse.text.includes('Older live Role'), 'still-active history outside the page is not restored again');
            const restoredTag = restoredResponse.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': restoredTag })).status, 304, 'the restored response is stable behind ETag/304');

            // Widening the page serves the restored row inside items (original position) without clearing its durable
            // receipt; narrowing again keeps the still-active history and offers the restoration again, so a failed
            // Network write or another reader cannot lose it.
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest]);
            assert.deepStrictEqual(r.json().withdrawn, [], 'still-active history outside the page is never withdrawn');
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [middle], 'a wider GET does not consume a restoration receipt');
            assert.strictEqual(r.json().restored[0].at, '2026-12-02T10:00:00.000Z', 'repeat restoration keeps the original timestamp');
        });

        await check('real board re-ingestion refreshes fields without moving the original publication time across repeated withdrawals and restorations', async () => {
            await reset();
            const oldest = await add(11, 'Original Role', '2026-12-01T08:00:00.000Z', { company: 'Old Co', salary: '€90,000' });
            const middle = await add(12, 'Middle Role', '2026-12-02T10:00:00.000Z', { company: 'Middle Co', salary: '€110,000' });
            const newest = await add(13, 'Newest Role', '2026-12-03T12:00:00.000Z', { company: 'Newest Co', salary: '€130,000' });
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest]);
            assert.strictEqual(r.json().items.find((i) => i.id === oldest).at, '2026-12-01T08:00:00.000Z');

            // Normal board re-ingestion while active changes the source date and salary; the feed item keeps the
            // original publication time and refreshes the public card fields.
            const rowOf = async (id) => await db.maybe('SELECT * FROM work_listings WHERE id = $1', [id]);
            const reingest = async (id, patch = {}) => {
                const row = await rowOf(id);
                await store.upsertListing(db, {
                    ...row,
                    title: patch.title ?? row.title,
                    company: patch.company ?? row.company,
                    salary: patch.salary ?? row.salary,
                    posted_at: patch.posted_at !== undefined ? patch.posted_at : row.posted_at,
                    sort_at: patch.sort_at ?? row.sort_at,
                }, new Date().toISOString());
            };
            await reingest(oldest, { title: 'Updated Original Role', company: 'New Co', salary: '€105,000', posted_at: '2026-12-25T08:00:00.000Z', sort_at: '2026-12-25T08:00:00.000Z' });
            r = await feed(50);
            const activeItem = r.json().items.find((i) => i.id === oldest);
            assert.strictEqual(activeItem.at, '2026-12-01T08:00:00.000Z', 're-ingestion keeps the original publication time');
            assert.strictEqual(activeItem.title, 'Updated Original Role');
            assert.ok(activeItem.text.includes('New Co') && activeItem.text.includes('€105,000'), activeItem.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest], 're-ingestion does not move the original feed position');

            // Expire, re-ingest with a changed date and new title/salary: the restored card returns at its original
            // time while refreshing salary/company/title.
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [oldest]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: oldest, type: 'job' }]);
            await reingest(oldest, { title: 'Restored Once', company: 'Once Co', salary: '€115,000', posted_at: '2027-01-05T08:00:00.000Z', sort_at: '2027-01-05T08:00:00.000Z' });
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest]);
            assert.strictEqual(r.json().restored.length, 1);
            assert.strictEqual(r.json().restored[0].id, oldest);
            assert.strictEqual(r.json().restored[0].at, '2026-12-01T08:00:00.000Z', 'restored re-ingested job keeps its original publication time');
            assert.strictEqual(r.json().restored[0].title, 'Restored Once');
            assert.ok(r.json().restored[0].text.includes('Once Co') && r.json().restored[0].text.includes('€115,000'));
            assert.deepStrictEqual(r.json().withdrawn, []);

            // Expire and re-ingest again, this time omitting the source date: the original time still survives
            // repeated withdrawal/restoration and salary/fields refresh again.
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [oldest]);
            r = await feed(1);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: oldest, type: 'job' }]);
            const beforeMissing = await rowOf(oldest);
            await reingest(oldest, { title: 'Restored Twice', company: 'Twice Co', salary: '€125,000', posted_at: null, sort_at: beforeMissing.first_seen_at });
            r = await feed(1);
            assert.strictEqual(r.json().restored.length, 1);
            assert.strictEqual(r.json().restored[0].id, oldest);
            assert.strictEqual(r.json().restored[0].at, '2026-12-01T08:00:00.000Z', 'missing source date keeps the stored original publication time');
            assert.strictEqual(r.json().restored[0].title, 'Restored Twice');
            assert.ok(r.json().restored[0].text.includes('Twice Co') && r.json().restored[0].text.includes('€125,000'));
            const stored = await db.maybe('SELECT occurred_at FROM work_feed_publications WHERE source_id = $1', [oldest]);
            assert.ok(stored && stored.occurred_at, 'the original publication time is persisted in the receipt');

            // A wider reader includes the restored row in items at the original position with the refreshed fields.
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest, middle, oldest]);
            assert.strictEqual(r.json().items.find((i) => i.id === oldest).at, '2026-12-01T08:00:00.000Z');
            assert.ok(r.json().items.find((i) => i.id === oldest).text.includes('€125,000'));
            assert.deepStrictEqual(r.json().restored, []);
            r = await feed(1);
            assert.deepStrictEqual(r.json().restored.map((i) => [i.id, i.at]), [[oldest, '2026-12-01T08:00:00.000Z']], 'the narrow poll still sees the restored card at its original time');
        });

        await check('a job first served between tracking passes freezes its first-served time across overlapping ingest, salary refresh and withdrawal/restoration', async () => {
            await reset();
            const newer = await add(21, 'Newer role', '2026-12-10T00:00:00.000Z');
            const race = jid(20);
            const many = db.many;
            let insertRace = true;
            db.many = async function (sql, params) {
                if (insertRace && typeof sql === 'string' && sql.includes('LEFT JOIN work_feed_publications p')) {
                    insertRace = false;
                    // Overlapping ingest inserts a brand-new listing after the bulk tracking pass but before the page
                    // read: it is served in this response without a publication receipt yet.
                    await add(20, 'Race Role', '2026-12-01T00:20:00.000Z', { salary: '€100,000' });
                }
                return await many.call(this, sql, params);
            };
            let r;
            try {
                r = await feed(50);
            } finally {
                db.many = many;
            }
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer, race]);
            assert.strictEqual(r.json().items.find((i) => i.id === race).at, '2026-12-01T00:20:00.000Z');
            assert.ok(r.json().items.find((i) => i.id === race).text.includes('€100,000'));
            let receipt = await db.maybe('SELECT occurred_at, withdrawn FROM work_feed_publications WHERE source_id = $1', [race]);
            assert.strictEqual(receipt.occurred_at, '2026-12-01T00:20:00.000Z', 'the first-served time is recorded in the receipt');
            assert.strictEqual(receipt.withdrawn, false);

            const rowOf = async (id) => await db.maybe('SELECT * FROM work_listings WHERE id = $1', [id]);
            const reingest = async (patch = {}) => {
                const row = await rowOf(race);
                await store.upsertListing(db, {
                    ...row,
                    title: patch.title ?? row.title,
                    salary: patch.salary ?? row.salary,
                    posted_at: patch.posted_at !== undefined ? patch.posted_at : row.posted_at,
                    sort_at: patch.sort_at ?? row.sort_at,
                }, new Date().toISOString());
            };

            // Overlapping re-ingestion while live changes the source date (00:20 -> 00:40), sort key and salary.
            await reingest({ title: 'Race Role Updated', salary: '€200,000', posted_at: '2026-12-01T00:40:00.000Z', sort_at: '2026-12-01T00:40:00.000Z' });
            r = await feed(50);
            let item = r.json().items.find((i) => i.id === race);
            assert.strictEqual(item.at, '2026-12-01T00:20:00.000Z', 'the next ingest does not move the first-served time');
            assert.strictEqual(item.title, 'Race Role Updated');
            assert.ok(item.text.includes('€200,000'), 'salary refreshes while the time is frozen');

            // Missing source date also must not move the frozen time.
            await reingest({ salary: '€210,000', posted_at: null, sort_at: '2026-12-05T00:00:00.000Z' });
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer]);
            assert.strictEqual(r.json().restored.length, 0, 'a never-withdrawn row is still active history outside the page');
            r = await feed(50);
            item = r.json().items.find((i) => i.id === race);
            assert.strictEqual(item.at, '2026-12-01T00:20:00.000Z', 'missing source date keeps the frozen time');
            assert.ok(item.text.includes('€210,000'));

            // Expire, re-ingest with changed date/salary and restore outside the page: original time + fresh salary.
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [race]);
            r = await feed(1);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: race, type: 'job' }]);
            await reingest({ title: 'Race Restored', salary: '€220,000', posted_at: '2027-01-01T00:00:00.000Z', sort_at: '2027-01-01T00:00:00.000Z' });
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer]);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [race]);
            assert.strictEqual(r.json().restored[0].at, '2026-12-01T00:20:00.000Z', 'restoration keeps the frozen first-served time');
            assert.strictEqual(r.json().restored[0].title, 'Race Restored');
            assert.ok(r.json().restored[0].text.includes('€220,000'));
            receipt = await db.maybe('SELECT occurred_at FROM work_feed_publications WHERE source_id = $1', [race]);
            assert.strictEqual(receipt.occurred_at, '2026-12-01T00:20:00.000Z', 'the stored publication time never moves');
            r = await feed(50);
            item = r.json().items.find((i) => i.id === race);
            assert.strictEqual(item.at, '2026-12-01T00:20:00.000Z');
            assert.ok(item.text.includes('€220,000'));
            assert.deepStrictEqual(r.json().restored, []);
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

        await check('restoration stays durable across a wider reader and an expiry between marking and reading', async () => {
            await reset();
            const rows = [];
            for (let n = 1; n <= 52; n++) {
                const at = new Date(Date.parse('2026-11-01T00:00:00.000Z') + n * 3600000).toISOString();
                rows.push({ id: await add(n, `Role ${n}`, at), at });
            }
            const oldest = rows[0];
            const newest = rows[rows.length - 1];
            const top50 = rows.slice(2).reverse().map((x) => x.id);

            // Let this request's page snapshot see the oldest row live, then expire it right before the dead-set
            // read (the old separate marking/reading window). It is still withdrawn, and must stay restorable.
            const many = db.many;
            let expireBeforeDead = oldest.id;
            db.many = async function (sql, params) {
                if (expireBeforeDead && typeof sql === 'string' && sql.includes('l.id IS NULL')) {
                    const id = expireBeforeDead;
                    expireBeforeDead = null;
                    await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [id]);
                }
                return await many.call(this, sql, params);
            };
            let r;
            try {
                r = await feed(50);
            } finally {
                db.many = many;
            }
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), top50);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: oldest.id, type: 'job' }]);
            assert.deepStrictEqual(r.json().restored, []);

            // The row is live again below Network's first 50. A 100-item reader serves it in items but must keep
            // the restoration receipt for Network's 50-item poll.
            await db.query('UPDATE work_listings SET expired = false WHERE id = $1', [oldest.id]);
            r = await feed(100);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().items.length, 52);
            assert.strictEqual(r.json().items[51].id, oldest.id);
            assert.deepStrictEqual(r.json().restored, [], 'a wide page serves the row in items');
            let receipt = await db.maybe('SELECT withdrawn FROM work_feed_publications WHERE source_id = $1', [oldest.id]);
            assert.strictEqual(receipt.withdrawn, true, 'the wide reader keeps the restoration receipt');

            // Network's 50-item poll receives the row in restored at its original timestamp, stable on 304 and
            // still present for a reader without the ETag.
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), top50);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id]);
            assert.strictEqual(r.json().restored[0].at, oldest.at, 'restored row keeps its original publication time');
            assert.strictEqual(r.json().restored[0].title, 'Role 1');
            const restoredTag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': restoredTag })).status, 304, 'the durable restored response stays behind its ETag');
            r = await feed(50);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id], 'another reader still receives the restoration');
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newest.id]);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id], 'a narrower reader is not the only one served');
            receipt = await db.maybe('SELECT withdrawn FROM work_feed_publications WHERE source_id = $1', [oldest.id]);
            assert.strictEqual(receipt.withdrawn, true, 'restoration stays pending while outside the first 50');

            // Once the restored row rises into Network's first 50 it is served in items without clearing its receipt;
            // if one new opening pushes it to rank 51, the next 50/100 polls still restore it at its original time.
            await db.query('UPDATE work_listings SET expired = true WHERE id = ANY($1::text[])', [[rows[50].id, rows[51].id]]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.json().items.some((i) => i.id === oldest.id), 'the restored row is now inside the first 50');
            assert.strictEqual(r.json().items.findIndex((i) => i.id === oldest.id), 49, 'the row is at rank 50');
            assert.deepStrictEqual(r.json().restored, [], 'a row served inside the page is not duplicated in restored');
            receipt = await db.maybe('SELECT withdrawn FROM work_feed_publications WHERE source_id = $1', [oldest.id]);
            assert.strictEqual(receipt.withdrawn, true, 'serving inside the page keeps the restoration receipt');
            assert.ok(r.json().items.some((i) => i.id === rows[1].id), 'still-active history outside the page stays untouched');

            const opening = await add(53, 'New opening role', '2026-12-10T10:00:00.000Z');
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().items[0].id, opening);
            assert.ok(!r.json().items.some((i) => i.id === oldest.id), 'the new opening moves the restored row to rank 51');
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id], 'rank 51 still receives the durable restoration');
            assert.strictEqual(r.json().restored[0].at, oldest.at, 'rank 51 restoration keeps the original timestamp');
            const rankTag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': rankTag })).status, 304, 'the rank 51 restored response is stable behind 304');
            // Salary refreshes at the rank edge while the restored row keeps its frozen timestamp and position.
            await db.query('UPDATE work_listings SET salary = $2 WHERE id = $1', [oldest.id, '€222,000']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id]);
            assert.strictEqual(r.json().restored[0].at, oldest.at);
            assert.ok(r.json().restored[0].text.includes('€222,000'), 'rank 51 restoration refreshes salary');
            r = await feed(100);
            assert.ok(r.json().items.some((i) => i.id === oldest.id), 'a 100-item walk includes the restored row in items');
            assert.ok(r.json().items.find((i) => i.id === oldest.id).text.includes('€222,000'), 'rank 50/item view refreshes salary');
            assert.strictEqual(r.json().items.find((i) => i.id === oldest.id).at, oldest.at);
            assert.deepStrictEqual(r.json().restored, [], 'a 100-item walk does not duplicate a served row in restored');
            r = await feed(50);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id], 'the receipt survives the 100-item GET too');
            receipt = await db.maybe('SELECT withdrawn FROM work_feed_publications WHERE source_id = $1', [oldest.id]);
            assert.strictEqual(receipt.withdrawn, true, 'no GET clears a restoration receipt before Network commits');
            await db.query('UPDATE work_listings SET expired = true WHERE id = $1', [oldest.id]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn.map((i) => i.id).sort(), [rows[50].id, rows[51].id, oldest.id].sort(), 'expiry after a restoration withdraws it again');
            assert.deepStrictEqual(r.json().restored, []);
            await db.query('UPDATE work_listings SET expired = false WHERE id = $1', [oldest.id]);
            r = await feed(50);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [oldest.id], 'reappearance restores at the original timestamp again');
            assert.strictEqual(r.json().restored[0].at, oldest.at);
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
