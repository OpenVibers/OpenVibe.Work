'use strict';
/**
 * Plan card 94 (UI note #1469, the rest of it): when the board's salary field and the listing's own text give different
 * figures, the listing's words are shown, marked as from the text, with the board's figure beside them and said not to
 * match. A figure the two agree on stays the board's. The card, the listing's page, the API (`pay`), the JSON-LD and
 * the Search document all make the same decision (server/jobs/pay.js); nothing is estimated.
 *
 * The listings come from the stand-in board through the real ingest, so what is shown is what was really stored.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { payOf, figures } = require('../server/jobs/pay');
const { describe } = require('../server/search-index');

const text = (h) => String(h).replace(/<[^>]+>/g, '').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
const ldBlocks = (h) => [...h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]))
    // A script's nodes, each with the @context it is read in: its own, or that of the @graph it sits in.
    .flatMap((b) => (Array.isArray(b['@graph']) ? b['@graph'].map((n) => ({ '@context': b['@context'], ...n })) : [b]));
const payLine = (h) => text((h.match(/<p class="job-pay[^"]*">[\s\S]*?<\/p>/) || [''])[0]);

(async () => {
    const t = await boot();
    try {
        const job = (id, title, salary, body) => t.boards.add('remotive', {
            id, url: `https://remotive.com/remote-jobs/medical/${id}`, title, company_name: 'Northgate Care',
            category: 'Medical', tags: [], job_type: 'full_time', publication_date: '2026-10-04T09:00:00',
            candidate_required_location: 'United Kingdom', salary, description: `<p>${body}</p>`,
        });
        job(1469001, 'Clinical Director', '£70,000 - £80,000', 'Lead our clinical team in London. Salary up to £85,000 DOE.');
        job(1469002, 'Ward Manager', '£45k', 'Run the ward. Salary £45,000 per year.');
        job(1469003, 'Care Lead', 'Competitive', 'Lead the night shift. Pay: £32,000 a year.');
        await t.ctx.ingest.runAll();
        const api = async (title) => (await t.get(`/api/v1/jobs?q=${encodeURIComponent(title)}`)).json().jobs[0];

        await check('figures read thousands, k and ranges the same way', async () => {
            assert.deepStrictEqual(figures('£30k - £35k'), { cur: '£', amounts: [30000, 35000] });
            assert.deepStrictEqual(figures('$100,000–$120,000 a year').amounts, [100000, 120000]);
            assert.deepStrictEqual(figures('85.000 €').amounts, [85000]);
            assert.strictEqual(payOf({ salary: '$100,000–$120,000 a year', excerpt: 'Salary up to $120k.' }).source, 'board', 'the same top figure agrees');
            assert.strictEqual(payOf({ salary: '€80,000', excerpt: 'Salary £80,000.' }).conflict, true, 'another currency does not agree');
            assert.deepStrictEqual(payOf({ salary: '', excerpt: 'Competitive pay.' }), { text: '', source: null, board: '', conflict: false });
        });

        await check('a board figure the listing\'s text disputes: the text is shown, the board\'s figure beside it', async () => {
            const j = await api('Clinical Director');
            assert.strictEqual(j.salary, '£70,000 - £80,000', 'the board\'s raw field is still given as it came');
            assert.deepStrictEqual(j.pay, { text: 'up to £85,000 DOE', source: 'listing_text', board_text: '£70,000 - £80,000', conflict: true });
            const page = (await t.get(`/jobs/${j.id}`)).text;
            assert.strictEqual(payLine(page), "Salary: up to £85,000 DOE (from the listing's text; the board says £70,000 - £80,000, which does not match)");
            const list = (await t.get('/jobs?q=Clinical')).text;
            assert.strictEqual(payLine(list), payLine(page), 'the card says what the page says');
            const ld = ldBlocks(page).find((b) => b['@type'] === 'JobPosting');
            assert.ok(ld && !('baseSalary' in ld), 'a disputed figure is not published as structured data');
            const row = (await t.ctx.s.db.many('SELECT * FROM work_listings WHERE id = $1', [j.id]))[0];
            assert.match(describe(row).summary, /up to £85,000 DOE$/, 'Search gets the listing\'s words, not the board\'s figure');
            assert.doesNotMatch(describe(row).summary, /£70,000/);
        });

        await check('a figure both agree on stays the board\'s', async () => {
            const j = await api('Ward Manager');
            assert.deepStrictEqual(j.pay, { text: '£45k', source: 'board', board_text: null, conflict: false });
            const page = (await t.get(`/jobs/${j.id}`)).text;
            assert.strictEqual(payLine(page), 'Salary: £45k (as the board gives it)');
            assert.deepStrictEqual(ldBlocks(page).find((b) => b['@type'] === 'JobPosting').baseSalary, { '@type': 'MonetaryAmount', description: '£45k' });
        });

        await check('a board field with no figure gives way to the text\'s figure, and is still named', async () => {
            const j = await api('Care Lead');
            assert.deepStrictEqual(j.pay, { text: '£32,000 a year', source: 'listing_text', board_text: 'Competitive', conflict: false });
            assert.strictEqual(payLine((await t.get(`/jobs/${j.id}`)).text), "Salary: £32,000 a year (from the listing's text; the board says Competitive)");
        });
    } finally {
        await t.close();
    }
    done();
})();
