'use strict';
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const landing = require('../server/jobs/landing');
const store = require('../server/jobs/store');
const { figures } = require('../server/jobs/kept-figures');

const until = async (predicate) => {
    for (let i = 0; i < 200; i++) {
        const value = await predicate();
        if (value) return value;
        await new Promise(r => setTimeout(r, 10));
    }
    throw Error('background figure refresh did not finish');
};

(async () => {
    const t = await boot();
    const s = t.ctx.s, db = s.db;
    let clock = Date.parse('2026-12-26T00:00:00.000Z');
    const options = () => ({ now: clock, clock: () => clock, ttlMs: 180000 });
    try {
        const add = async (i) => {
            const at = new Date(clock).toISOString();
            await db.query(`INSERT INTO work_listings
                (id,source,source_id,url,title,company,location,remote,tags,salary,excerpt,search_text,posted_at,sort_at,fetched_at,first_seen_at,last_seen_at,expired)
                VALUES ($1,'remotive',$1,'https://example.invalid/job','Engineer','Company','Berlin',true,'design','100','Excerpt','engineer',$2,$2,$2,$2,$2,false)`,
            [`job_${String(i).padStart(26, '0')}`, at]);
        };
        for (let i = 1; i <= 30; i++) await add(i);
        const sel = { remote: true };
        await check('warm landing aggregates are reused across pagination; rows remain fresh under newly incremented totals', async () => {
            let totals = 0, hiring = 0, rowReads = 0;
            const maybe = db.maybe, many = db.many;
            db.maybe = function(sql, args) {
                if (sql.includes('count(*) AS n, count(*) FILTER')) totals++;
                return maybe.call(this, sql, args);
            };
            db.many = function(sql, args) {
                if (sql.includes('mode() WITHIN GROUP')) hiring++;
                if (sql.includes('SELECT * FROM work_listings')) rowReads++;
                return many.call(this, sql, args);
            };
            try {
                const [a, b] = await Promise.all([landing.read(s, sel, options()), landing.read(s, sel, options())]);
                assert.deepEqual([a.count, a.remote, a.week, a.salaried, a.companies, a.pages], [30,30,30,30,1,1]);
                assert.deepEqual([b.count, totals, hiring, rowReads], [30,1,1,2]);
                await add(31);
                const page2 = await landing.read(s, sel, { ...options(), page: 2 });
                assert.equal(page2.rows.length, 1);
                assert.equal(page2.pages, 2, 'a real new page cannot disappear because kept count is stale');
                assert.equal(page2.count, 30);
                assert.deepEqual([totals,hiring,rowReads], [1,1,3]);
                clock += 180001;
                const stale = await landing.read(s, sel, options());
                assert.equal(stale.count, 30, 'old value answers without waiting for refresh');
                const fresh = await until(async () => { const r = await landing.read(s, sel, options()); return r.count === 31 && r; });
                assert.deepEqual([fresh.count, fresh.remote, fresh.week, fresh.salaried, totals, hiring], [31,31,31,31,2,2]);
            } finally { db.maybe = maybe; db.many = many; }
        });

        await check('home and source counts are held, with separate option keys; expiry appears on refresh', async () => {
            const a = await store.homeSummary(s, options());
            const sources = await store.countsBySource(s, { kept: true, ttlMs: 180000, now: () => clock });
            assert.deepEqual([a.total,a.remote,a.salaried,a.week,sources.get('remotive').count], [31,31,31,31,31]);
            await db.query("UPDATE work_listings SET expired=true WHERE id='job_00000000000000000000000001'");
            assert.equal((await store.homeSummary(s, options())).total, 31);
            assert.equal((await store.homeSummary(s, { ...options(), tags: 1 })).total, 30);
            assert.equal((await store.countsBySource(s)).get('remotive').count, 30, 'uncached source API stays exact');
            clock += 180001;
            assert.equal((await store.homeSummary(s, options())).total, 31);
            const b = await until(async () => { const r = await store.homeSummary(s, options()); return r.total === 30 && r; });
            assert.deepEqual([b.total,b.remote,b.salaried,b.week], [30,30,30,30]);
        });

        await check('a held read never awaits a slow refresh, dedupes it and retains counts on failure, then retries', async () => {
            const storeKey = {}, key = 'test', opts = { now: () => clock, ttlMs: 180000 };
            let calls = 0;
            const first = () => { calls++; return 5; };
            assert.deepEqual(await Promise.all([figures(storeKey,key,first,opts),figures(storeKey,key,first,opts)]), [5,5]);
            assert.equal(calls, 1);
            clock += 180001;
            let reject;
            const stalled = () => { calls++; return new Promise((_,r) => { reject = r; }); };
            assert.equal(await figures(storeKey,key,stalled,opts), 5);
            assert.equal(await figures(storeKey,key,stalled,opts), 5);
            assert.equal(calls, 2);
            reject(Error('fixture unavailable'));
            await new Promise(r => setImmediate(r));
            assert.equal(await figures(storeKey,key,first,opts), 5);
            assert.equal(calls, 2, 'failure retries are paced');
            clock += 30001;
            assert.equal(await figures(storeKey,key,() => { calls++; return 7; },opts), 5);
            await until(async () => await figures(storeKey,key,first,opts) === 7);
            assert.equal(calls, 3);
        });
    } finally { await t.close(); }
    done();
})().catch(err => { console.error(err); process.exit(1); });
