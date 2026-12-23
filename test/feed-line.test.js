'use strict';
/**
 * Plan card 86 (PRODUCT-01) on Work: a listing in a feed names its board, says a pay figure is pay, keeps a region
 * readable, and is cut on whole characters. One line (server/render/listing.js feedLine) serves the four outputs that
 * show a listing as text: Network's feed (/api/v1/feed/public), RSS, Atom and JSON Feed, and a search's /jobs.atom.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { clip, excerpt } = require('../server/jobs/text');
const listing = require('../server/render/listing');

const jid = (n) => `job_${String(n).padStart(26, '0')}`;
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const EMOJI = '\u{1F600}';

(async () => {
    await check('a cut never ends inside a character, and says it was cut', async () => {
        const run = `a${EMOJI.repeat(300)}`;
        for (const n of [20, 21, 300, 301]) {
            const c = clip(run, n);
            assert.ok(!LONE.test(c), `clip(${n}) leaves no half emoji`);
            assert.ok(c.length <= n && c.endsWith('…'), `clip(${n}) fits and ends in …`);
        }
        const e = excerpt(`<p>${run}</p>`);
        assert.ok(!LONE.test(e) && e.endsWith('…'), 'the stored excerpt is cut on a whole character too');
        assert.strictEqual(clip(`${'e'.repeat(9)}e\u0301x`, 11), `${'e'.repeat(9)}…`, 'an accent is not split from its letter');
        assert.strictEqual(clip('short', 10), 'short', 'text that fits is unchanged');
    });

    await check('the board stays named when the rest is long', async () => {
        const row = { id: jid(9), source: 'remotive', title: 'T', company: 'C'.repeat(400), location: 'L'.repeat(400), remote: false, job_type: 'full_time', salary: '9'.repeat(400), excerpt: 'word '.repeat(200) };
        const line = listing.feedLine(row, { source: { name: 'Remotive' }, company: true, max: 500 });
        assert.ok(line.length <= 500, `fits in 500 (${line.length})`);
        assert.ok(line.endsWith(' — Listing from Remotive'));
    });

    const t = await boot();
    const db = t.ctx.s.db;
    const add = async (n, { title, company, location, remote, salary, excerpt: text }) => {
        const at = `2026-12-0${n}T10:00:00.000Z`;
        await db.query(
            `INSERT INTO work_listings
                (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt,
                 search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
             VALUES ($1, 'remotive', $2, $3, $4, $5, $6, $7, '', 'full_time', $8, $9, $10, $11, $11, $11, $11, $11, false)`,
            [jid(n), `feed-line-${n}`, `https://remotive.com/jobs/${n}`, title, company, location, remote, salary, text,
                `${title} ${company}`.toLowerCase(), at]);
        return jid(n);
    };
    try {
        const paid = await add(1, { title: 'Platform Engineer', company: 'Meridian Rail', location: 'Remote (EU)', remote: true, salary: '€70,000 – €85,000', excerpt: 'Run the platform.' });
        const unpaid = await add(2, { title: 'Writer', company: 'Longform', location: 'Leeds', remote: false, salary: '', excerpt: 'Write long things.' });
        const emoji = await add(3, { title: 'Emoji Wrangler', company: 'Smile Co', location: 'Tokyo', remote: false, salary: '', excerpt: `x${EMOJI.repeat(300)}` });

        const outputs = {
            'network feed': async () => {
                const r = await t.get('/api/v1/feed/public?limit=100');
                assert.strictEqual(r.status, 200, r.text);
                return Object.fromEntries(r.json().items.map((i) => [i.id, i.text]));
            },
            'JSON Feed': async () => {
                const r = await t.get('/feed.json');
                assert.strictEqual(r.status, 200, r.text);
                return Object.fromEntries(r.json().items.map((i) => [i.id.split('/jobs/')[1], i.summary || i.content_text]));
            },
            RSS: async (path = '/feed.xml') => {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, r.text);
                assert.ok(!r.text.includes('\uFFFD'), `${path}: no replacement character`);
                const out = {};
                for (const m of r.text.matchAll(/\/jobs\/(job_[0-9a-z]{26})[\s\S]*?<(?:description|summary)>([^<]*)</g)) out[m[1]] = m[2].replace(/&amp;/g, '&');
                return out;
            },
            Atom: async () => outputs.RSS('/feed.atom'),
            'search Atom': async () => outputs.RSS('/jobs.atom'),
        };
        for (const [name, read] of Object.entries(outputs)) {
            await check(`${name}: the pay is labelled, the region readable, the board named, the text whole`, async () => {
                const text = await read();
                assert.ok(text[paid], `${name} has the paid listing`);
                assert.ok(text[paid].includes('EU · Remote'), `${name}: the region without its brackets: ${text[paid]}`);
                assert.ok(text[paid].includes('Salary: €70,000 – €85,000'), `${name}: the figure says it is the pay: ${text[paid]}`);
                assert.ok(text[paid].endsWith('Listing from Remotive'), `${name}: the board named: ${text[paid]}`);
                assert.ok(!text[unpaid].includes('Salary'), `${name}: no pay line when the board gave none`);
                assert.ok(text[unpaid].includes('Leeds') && text[unpaid].endsWith('Listing from Remotive'));
                assert.ok(!LONE.test(text[emoji]) && !text[emoji].includes('\uFFFD'), `${name}: no half emoji`);
                assert.ok(text[emoji].length <= 500 && text[emoji].includes('… — Listing from Remotive'), `${name}: cut, marked and named: ${text[emoji].slice(-40)}`);
            });
        }
    } finally {
        await t.close();
    }
    done();
})();
