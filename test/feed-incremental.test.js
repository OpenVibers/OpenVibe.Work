'use strict';
/** Real PostgreSQL plans and feed responses on synthetic rows only. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDb } = require('openvibe-sdk/db');
const { createStore, MIGRATIONS } = require('../server/db');
const { serve } = require('../server/feed-source');

const at = '2026-12-01T00:00:00.000Z';
const later = '2026-12-02T00:00:00.000Z';
const fixture = (n) => `job_${String(n).padStart(26, '0')}`;
async function add(db, from, to, time = at) {
    await db.query(`INSERT INTO work_listings
        (id, source, source_id, url, title, company, remote, tags, excerpt, search_text, posted_at,
         sort_at, fetched_at, first_seen_at, last_seen_at, expired)
        SELECT 'job_'||lpad(i::text,26,'0'), 'remotive', i::text, 'https://example.invalid/job/'||i, 'Role '||i,
               'Synthetic company', false, '', 'Excerpt', 'role', $3, $3, $3, $3, $3, false
        FROM generate_series($1::int,$2::int) i`, [from, to, time]);
}

// EXPLAIN ANALYZE executes each statement in a rolled-back savepoint, then the actual statement runs once.
// Sum the actual relation tuples visited (including rows removed by filters) across all nodes and loops.
async function measuredServe(s) {
    const db = s.db;
    const query = db.query, many = db.many;
    const plans = [];
    const collect = async (sql, args) => {
        await query.call(db, 'SAVEPOINT measure_feed_statement');
        let rows;
        try { rows = await query.call(db, 'EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, args); }
        finally {
            await query.call(db, 'ROLLBACK TO SAVEPOINT measure_feed_statement');
            await query.call(db, 'RELEASE SAVEPOINT measure_feed_statement');
        }
        const raw = rows.rows[0]['QUERY PLAN'];
        const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw)[0].Plan;
        plans.push(plan);
    };
    db.query = async function (sql, args) {
        await collect(sql, args);
        return query.call(this, sql, args);
    };
    db.many = async function (sql, args) {
        await collect(sql, args);
        return many.call(this, sql, args);
    };
    let out;
    try { out = await serve(s); } finally { db.query = query; db.many = many; }
    let visited = 0;
    const visit = (p, depth = 0) => {
        const loops = p['Actual Loops'] || 0;
        const rows = ((p['Actual Rows'] || 0) + (p['Rows Removed by Filter'] || 0) + (p['Rows Removed by Index Recheck'] || 0)) * loops;
        if (p['Relation Name'] && !p['Node Type'].includes('Modify')) visited += rows;
        console.log(`${'  '.repeat(depth)}${p['Node Type']} ${p['Relation Name'] || ''} ${p['Index Name'] || ''} rows=${p['Actual Rows']} loops=${loops} filtered=${p['Rows Removed by Filter'] || 0}`);
        for (const child of p.Plans || []) visit(child, depth + 1);
    };
    for (const p of plans) visit(p);
    console.log(`Feed second read: ${visited} relation rows across ${plans.length} statements`);
    return { out, visited };
}

(async () => {
    const dir = fs.mkdtempSync(path.join(process.env.WORK_TEST_TMP || os.tmpdir(), 'work-feed-incremental-'));
    const db = createDb({ pglite: dir, service: 'work-test', log: { log() {}, warn() {}, error: console.error } });
    try {
        // Exercise the upgrade: old listings and a receipt exist before the new migration.
        const legacy = path.join(dir, 'legacy-migrations');
        fs.mkdirSync(legacy);
        for (const file of fs.readdirSync(MIGRATIONS).filter(f => /^00(?:0\d|1[0-7])_/.test(f))) fs.copyFileSync(path.join(MIGRATIONS, file), path.join(legacy, file));
        await db.migrate({ dir: legacy });
        await add(db, 1, 60000);
        await db.query('INSERT INTO work_feed_publications (source_id, occurred_at) VALUES ($1,$2)', [fixture(1), at]);
        // A sizeable historical expired population with finished withdrawal windows must not be reread either.
        await db.query('UPDATE work_listings SET expired=true WHERE source_id::int BETWEEN 2 AND 10001');
        await db.query(`INSERT INTO work_feed_publications (source_id, occurred_at, withdrawn, withdrawn_at)
            SELECT id, posted_at, true, '2026-11-01T00:00:00.000Z' FROM work_listings WHERE expired=true`);
        await db.migrate({ dir: MIGRATIONS });
        const s = createStore(db, { now: () => Date.parse(later) });
        await db.query('ANALYZE work_listings');
        await db.query('ANALYZE work_feed_publications');
        const first = await serve(s);
        assert.equal(first.items.length, 50);
        assert.equal(first.items[0].id, fixture(60000));

        await add(db, 60001, 60001, later);
        await db.query('UPDATE work_listings SET expired=true WHERE id=$1', [fixture(1)]);
        const second = await measuredServe(s);
        assert.equal(second.out.items[0].id, fixture(60001));
        assert.deepEqual(second.out.withdrawn, [{ id: fixture(1), type: 'job' }]);
        assert.ok(second.visited < 500, `second poll should visit fewer than 500 relation rows, got ${second.visited}`);
        assert.deepEqual(await serve(s), second.out);

        // Timestamp stays put even on a source-date correction/relisting outside the page.
        await db.query('UPDATE work_listings SET expired=false,posted_at=$2,sort_at=$2,salary=$3 WHERE id=$1',
            [fixture(1), '2027-01-01T00:00:00.000Z', 'New salary']);
        const restored = await serve(s);
        assert.deepEqual(restored.withdrawn, []);
        assert.equal(restored.items[0].id, fixture(60001));
        assert.equal(restored.restored[0].id, fixture(1));
        assert.equal(restored.restored[0].at, at);
        // Removal is a withdrawal too. An uncommitted insert never leaves a receipt.
        await assert.rejects(s.tx(async () => { await add(db, 60002, 60002, later); throw Error('rollback fixture'); }));
        assert.equal(Number(await db.value('SELECT count(*) FROM work_feed_publications WHERE source_id=$1', [fixture(60002)])), 0);
        await db.query('DELETE FROM work_listings WHERE id=$1', [fixture(1)]);
        assert.deepEqual((await serve(s)).withdrawn, [{ id: fixture(1), type: 'job' }]);
        console.log('feed-incremental: all passed');
    } finally { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(err => { console.error(err); process.exitCode = 1; });
