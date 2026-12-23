'use strict';
/**
 * The feed's `withdrawn` list is bounded (recheck of Work#490). Expired listings are kept forever, and every listing is
 * tracked for the feed, so before this every listing that ever expired was named in every answer of
 * GET /api/v1/feed/public for good (about 500 a day from Arbeitnow alone), and Network deleted each one again on every
 * changed read. A withdrawal is now announced for WITHDRAWN_DAYS after the listing left, then dropped; a listing that
 * comes back and leaves again is announced again for a fresh window.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { WITHDRAWN_DAYS } = require('../server/feed-source');

const DAY = 86_400_000;
const jid = (n) => `job_${String(n).padStart(26, '0')}`;

(async () => {
    let clock = Date.parse('2026-12-22T12:00:00.000Z');
    const t = await boot({ now: () => clock });
    const db = t.ctx.s.db;
    const add = async (n, at, expired = false) => {
        const id = jid(n);
        await db.query(
            `INSERT INTO work_listings
                (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt,
                 search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
             VALUES ($1, 'remotive', $2, $3, $4, 'Company', 'Berlin', true, '', 'full_time', '', 'Build things.',
                     $4, $5, $5, $5, $5, $5, $6)`,
            [id, `feed-window-${n}`, `https://remotive.com/jobs/${n}`, `Window Role ${n}`, at, expired]);
        return id;
    };
    const feed = async () => {
        const r = await t.get('/api/v1/feed/public?limit=50');
        assert.strictEqual(r.status, 200, r.text);
        return r.json();
    };
    const setExpired = (id, expired) => db.query('UPDATE work_listings SET expired = $2 WHERE id = $1', [id, expired]);

    try {
        await check('a withdrawal is announced for a bounded time, not forever', async () => {
            assert.ok(WITHDRAWN_DAYS >= 1 && WITHDRAWN_DAYS <= 30, `WITHDRAWN_DAYS ${WITHDRAWN_DAYS}`);
            const live = await add(1, '2026-12-20T08:00:00.000Z');
            const gone = await add(2, '2026-12-19T08:00:00.000Z');
            // Expired before the feed ever tracked it (legacy history): announced once, inside the window, too.
            const old = await add(3, '2026-11-01T08:00:00.000Z', true);
            let d = await feed();
            assert.deepStrictEqual(d.items.map((i) => i.id), [live, gone]);
            assert.deepStrictEqual(d.withdrawn, [{ id: old, type: 'job' }]);

            await setExpired(gone, true);
            clock += DAY;
            d = await feed();
            assert.deepStrictEqual(d.items.map((i) => i.id), [live]);
            assert.deepStrictEqual(d.withdrawn.map((w) => w.id), [gone, old]);

            // Still named until its window ends (Network may have missed reads), dropped after it.
            const start = clock - DAY;
            clock = start + WITHDRAWN_DAYS * DAY - 60_000;
            d = await feed();
            assert.deepStrictEqual(d.withdrawn.map((w) => w.id), [gone, old]);
            clock = start + WITHDRAWN_DAYS * DAY + 60_000;
            d = await feed();
            assert.deepStrictEqual(d.withdrawn.map((w) => w.id), [gone], 'the older withdrawal has left the list');
            clock = start + (WITHDRAWN_DAYS + 1) * DAY + 60_000;
            d = await feed();
            assert.deepStrictEqual(d.withdrawn, [], 'expired listings are not named in every answer forever');
            assert.deepStrictEqual(d.items.map((i) => i.id), [live]);
        });

        await check('a listing that comes back and leaves again is withdrawn again', async () => {
            const back = jid(2);
            await setExpired(back, false);
            let d = await feed();
            assert.ok(d.items.some((i) => i.id === back), 'the returning listing is listed');
            assert.deepStrictEqual(d.withdrawn, []);

            clock += 30 * DAY;
            await setExpired(back, true);
            d = await feed();
            assert.deepStrictEqual(d.withdrawn, [{ id: back, type: 'job' }], 'its second expiry is announced');
            clock += (WITHDRAWN_DAYS + 1) * DAY;
            d = await feed();
            assert.deepStrictEqual(d.withdrawn, []);
        });

        await check('a listing restored by a read it came back during is withdrawn again when it next expires', async () => {
            // Withdrawn long ago: its first window is over.
            const flap = await add(10, '2026-10-01T08:00:00.000Z', true);
            let d = await feed();
            assert.ok(d.withdrawn.some((w) => w.id === flap));
            clock += 30 * DAY;
            d = await feed();
            assert.ok(!d.withdrawn.some((w) => w.id === flap), 'its first window has ended');

            // The board relists it while a read is under way, after the read decided what is live again: the read
            // still sends it in `restored`, so Network writes its card back.
            const many = db.many;
            db.many = async function (sql, params) {
                if (typeof sql === 'string' && sql.includes('p.withdrawn = true AND l.expired = false')) await setExpired(flap, false);
                return await many.call(this, sql, params);
            };
            try {
                d = await feed();
            } finally {
                db.many = many;
            }
            assert.deepStrictEqual(d.restored.map((i) => i.id), [flap], 'the relisted job is restored');

            // It expires again before the next read: that card must be withdrawn, not left for good.
            await setExpired(flap, true);
            clock += 60 * 60_000;
            d = await feed();
            assert.ok(d.withdrawn.some((w) => w.id === flap), `its second expiry is announced: ${JSON.stringify(d.withdrawn)}`);
            assert.ok(!d.restored.some((i) => i.id === flap));
        });
    } finally {
        await t.close();
    }
    done();
})();
