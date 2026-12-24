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
// Characters made of more than one code point: a flag (two regional indicators), a family (three people joined by
// ZWJ), a thumb with its skin tone, a Hangul syllable written as three jamo.
const MULTI = { flag: '\u{1F1EC}\u{1F1E7}', family: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', skin: '\u{1F44D}\u{1F3FD}', hangul: '\u1100\u1161\u11A8' };
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** `cut` (without its "…") is `full` up to a grapheme boundary. */
const onWhole = (full, cut) => {
    const body = cut.replace(/…$/, '');
    let at = 0;
    for (const { segment } of GRAPHEMES.segment(full)) { if (at >= body.length) break; at += segment.length; }
    return at === body.length && full.startsWith(body);
};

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

    await check('a cut never splits a character made of several code points', async () => {
        for (const [name, ch] of Object.entries(MULTI)) {
            const run = `a${ch.repeat(80)}`;
            for (let n = 3; n <= 60; n++) {
                const c = clip(run, n);
                assert.ok(c.length <= n && c.endsWith('…'), `${name}: clip(${n}) fits and ends in …`);
                assert.ok(onWhole(run, c), `${name}: clip(${n}) ends on a whole character: ${JSON.stringify(c.slice(-6))}`);
            }
            const long = `x${ch.repeat(200)}`;
            assert.ok(onWhole(long, excerpt(`<p>${long}</p>`)), `${name}: the stored excerpt ends on a whole character`);
        }
    });

    await check('the pay in a feed is the one the listing page shows', async () => {
        const row = { id: jid(8), source: 'remotive', title: 'T', company: 'C', location: 'London', remote: false, job_type: 'full_time', salary: '£70,000 - £80,000', excerpt: 'Salary up to £85,000 DOE. Great team.' };
        const line = listing.feedLine(row, { source: { name: 'Remotive' } });
        assert.ok(line.includes("Salary: up to £85,000 DOE (from the listing's text; the board says £70,000 - £80,000, which does not match)"), line);
        assert.ok(!line.includes('Salary: £70,000'), `the disputed board figure is not given as the pay: ${line}`);
        const textOnly = listing.feedLine({ ...row, salary: '' }, { source: { name: 'Remotive' } });
        assert.ok(textOnly.includes("Salary: up to £85,000 DOE (from the listing's text)"), textOnly);
        const agreed = listing.feedLine({ ...row, excerpt: 'Salary £80,000. Great team.' }, { source: { name: 'Remotive' } });
        assert.ok(agreed.includes('Salary: £70,000 - £80,000 —'), `a figure the text agrees with stays the board's: ${agreed}`);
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
        const flags = `x${MULTI.flag.repeat(150)}`;
        const flagged = await add(4, { title: 'Flag Collector', company: 'Vexillo', location: 'Oslo', remote: false, salary: '', excerpt: flags });
        const disputed = await add(5, { title: 'Analyst', company: 'Ledger', location: 'Leeds', remote: false, salary: '£70,000 - £80,000', excerpt: 'Salary up to £85,000 DOE. Great team.' });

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
                for (const m of r.text.matchAll(/\/jobs\/(job_[0-9a-z]{26})[\s\S]*?<(?:description|summary)>([^<]*)</g)) out[m[1]] = m[2].replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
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
                const cutFlags = text[flagged].split(' — ')[1];
                assert.ok(cutFlags && cutFlags.endsWith('…') && onWhole(flags, cutFlags), `${name}: no half flag: ${JSON.stringify((cutFlags || '').slice(-6))}`);
                assert.ok(text[disputed].includes("Salary: up to £85,000 DOE (from the listing's text; the board says £70,000 - £80,000, which does not match)"), `${name}: the disputed pay as the page says it: ${text[disputed]}`);
            });
        }
    } finally {
        await t.close();
    }
    done();
})();
