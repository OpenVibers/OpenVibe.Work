'use strict';
/**
 * Views on every job (the owner, 12-25: "add the views feature to everything else"). Every job card carries its one
 * ref, work:job:<id>, as data-ov-view and a <span data-ov-view-count> in its last line, beside the dates
 * (openvibe-shared/ov-views.js counts the impression and fills the number). A listing's page says it is opened with
 * data-ov-view-open on its <main> and shows the count beside the company. A listing the board stopped showing is out of
 * the search: its page and its card carry neither.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { listingItem } = require('../server/render/listing');

const cards = (text) => [...text.matchAll(/<li class="job-item" id="([^"]+)"([^>]*)>([\s\S]*?)<\/li>/g)].map((m) => ({ id: m[1], attrs: m[2], body: m[3] }));
const mainTag = (text) => (/<main id="main"[^>]*>/.exec(text) || [''])[0];

(async () => {
    const t = await boot();
    try {
        await t.ctx.ingest.runAll();
        const s = t.ctx.s;
        const now = new Date().toISOString();
        const add = (id, title, expired) => s.db.query(`INSERT INTO work_listings (id, source, source_id, url, title, company, location, remote, tags, job_type, salary, excerpt, search_text, posted_at, sort_at, fetched_at, first_seen_at, last_seen_at, expired)
            VALUES ($1, 'remotive', $1, 'https://remotive.com/x', $2, 'Views Test Co', 'Berlin, Germany', true, '', null, null, 'Builds things.', lower($2), $3, $3, $3, $3, $3, $4)`, [id, title, now, expired]);
        const OPEN = 'job_00000000000000000000000v01';
        const GONE = 'job_00000000000000000000000v02';
        await add(OPEN, 'Views Engineer', false);
        await add('job_00000000000000000000000v03', 'Views Designer', false);
        await add(GONE, 'Views Archivist', true);

        await check('every job card on every list carries its own ref and a count place in its last line', async () => {
            const seen = new Set();
            for (const path of ['/', '/jobs', '/jobs?q=views', '/jobs/remote', '/companies/views-test-co', `/jobs/${GONE}`]) {
                const page = await t.get(path);
                const list = cards(page.text);
                assert.ok(list.length > 0, `${path} shows job cards (${page.status})`);
                for (const c of list) {
                    assert.ok(c.attrs.includes(` data-ov-view="work:job:${c.id}"`), `${path}: card ${c.id} names work:job:${c.id}: ${c.attrs}`);
                    const last = (/<p class="job-provenance">([\s\S]*?)<\/p>/.exec(c.body) || [])[1] || '';
                    assert.ok(/posted|first seen/.test(last) && last.includes('<span class="muted job-views" data-ov-view-count></span>'), `${path}: card ${c.id} has the count beside its dates: ${last}`);
                    assert.strictEqual((c.body.match(/data-ov-view-count/g) || []).length, 1, `${path}: card ${c.id} has one count place`);
                    seen.add(c.id);
                }
            }
            assert.ok(seen.has(OPEN), 'the open listing was among the cards');
            assert.ok(!seen.has(GONE), 'a listing no longer on the board is never a card');
        });

        await check("an open listing's page is opened under its ref and shows its count beside the company", async () => {
            const page = await t.get(`/jobs/${OPEN}`);
            assert.strictEqual(page.status, 200);
            assert.strictEqual(mainTag(page.text), `<main id="main" class="page" data-ov-view-open="work:job:${OPEN}">`);
            const metaLine = (/<p class="job-meta">([\s\S]*?)<\/p>/.exec(page.text) || [])[1] || '';
            assert.ok(metaLine.includes('class="job-company"') && metaLine.includes(`<span class="job-views" data-ov-view-count="work:job:${OPEN}"></span>`), `the count stands in the meta line: ${metaLine}`);
            assert.strictEqual((page.text.match(/data-ov-view-open=/g) || []).length, 1, 'opened once');
        });

        await check('a listing no longer on the board: its page is not opened and shows no number', async () => {
            const page = await t.get(`/jobs/${GONE}`);
            assert.strictEqual(page.status, 410);
            assert.strictEqual(mainTag(page.text), '<main id="main" class="page">');
            assert.ok(!page.text.includes(`work:job:${GONE}`), 'its ref is nowhere on its page');
            const gone = String(listingItem({ id: GONE, title: 'x', company: 'y', excerpt: 'z', url: 'https://remotive.com/x', posted_at: now, expired: true }, { source: null }));
            assert.ok(!gone.includes('data-ov-view'), `a gone listing's card carries no ref and no count: ${gone}`);
        });

        await check('a page that shows no one listing is not opened as one', async () => {
            for (const path of ['/', '/jobs', '/sources', '/companies/views-test-co']) {
                assert.strictEqual(mainTag((await t.get(path)).text), '<main id="main" class="page">', path);
            }
        });
    } finally {
        await t.close();
    }
    done('job-views: every job card and open listing page carries work:job:<id> and its count place; a gone one neither');
})();
