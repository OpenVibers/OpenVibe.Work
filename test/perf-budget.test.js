'use strict';
// Size budgets for openvibe.work's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit about 10% above the
// 2026-10-08 measurement (see below); raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// Budgets are set from the numbers measured on 2026-10-08 (the real ones, fresh database), rounded up with about 10%
// headroom; file counts are the measured counts and external files stay at 0. The CSS budget was raised from 16.5/4.1
// when the listings arrived (the search form, a listing list and the source blocks in app.css): the measured page is
// 18.2 KB raw / 4.3 KB brotli, still two stylesheets and no external file. The home page itself stayed inside its own
// budget — the listings replace the skeleton's placeholder sections rather than adding to them.
const BUDGETS = {
    htmlRawKB: 83.5, // 83.5 openvibe-shared v4.531.0 (2026-12-26: measured 83.1, raised by pin-bump from 82); 82 openvibe-shared v4.492.0 (2026-12-23: measured 81.7, raised by pin-bump from 80.5); 80.5 openvibe-shared v4.479.0 (2026-12-21: measured 80.3, raised by pin-bump from 77.5); 77.5 openvibe-shared v4.422.0 (2026-12-13: measured 77.2, raised by pin-bump from 74.5); 74.5 openvibe-shared v4.406.0 (2026-12-11: measured 74.1, raised by pin-bump from 73.5); 73.5 openvibe-shared v4.391.0 (2026-12-10: measured 73.2, raised by pin-bump from 73); 73 openvibe-shared v4.345.0 (2026-11-28: measured 72.8, raised by pin-bump from 72.5); 72.5 openvibe-shared v4.336.0 (2026-11-21: measured 72.4, raised by pin-bump from 72); 72 openvibe-shared v4.291.0 (2026-11-17: measured 71.6, raised by pin-bump from 66); 66 openvibe-shared v4.285.0 (2026-11-16: measured 65.8, raised by pin-bump from 65.5); 65.5 openvibe-shared v4.256.0 (2026-11-14: measured 65.2, raised by pin-bump from 49.3); 49.3: measured 47.3 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    htmlBrotliKB: 14.5, // 14.5 openvibe-contracts v0.487.0 (2026-12-22: measured 14.1, raised by pin-bump from 14); 14 openvibe-shared v4.422.0 (2026-12-13: measured 13.6, raised by pin-bump from 13.5); 13.5 openvibe-shared v4.406.0 (2026-12-11: measured 13.1, raised by pin-bump from 13); 13 openvibe-shared v4.291.0 (2026-11-17: measured 12.6, raised by pin-bump from 12.5); 12.5 openvibe-shared v4.256.0 (2026-11-14: measured 12.1, raised by pin-bump from 11.1); 11.1: measured 10.6 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsFiles: 7, // 7 openvibe-shared v4.583.0 (2026-12-30: measured 7, raised by pin-bump from 6); 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 5); 5 (theme-loader, web-runtime, navbar, footer, boost: openvibe-shared/shell)
    jsRawKB: 394.5, // 2026-11-10: openvibe-shared 4.197.0 (the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 393: measured 392.5 KB raw with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 376.4: measured 376.3 KB raw with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 375.1: measured 367.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 94, // 94: measured 93.7 KB brotli with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 89.8: measured 89.7 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 89.5: measured 87.5 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 7, // 7 openvibe-shared v4.576.0 (2026-12-29: measured 7, raised by pin-bump from 5); 5 openvibe-shared v4.547.0 (2026-12-27: measured 5, raised by pin-bump from 4); 4 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 3 (app.css, the cached /shared/showcase.css and css/home.css, the curated home's counts, fields, cities, companies and questions, 2026-10-22)
    // CSS 82.5 / 14.8 (2026-12-06: the row of chips on the city, field and type pages; CI measured 81.8 / 14.6; was 81.5 / 14.5).
    cssRawKB: 125.5, // 125.5 openvibe-shared v4.604.0 (2027-01-02: measured 125.1, raised by pin-bump from 125); 125 openvibe-shared v4.600.0 (2027-01-01: measured 124.9, raised by pin-bump from 124.5); 124.5 openvibe-shared v4.598.0 (2027-01-01: measured 124.1, raised by pin-bump from 124); 124 openvibe-shared v4.576.0 (2026-12-29: measured 123.7, raised by pin-bump from 114.5); 114.5 openvibe-shared v4.559.0 (2026-12-28: measured 114.3, raised by pin-bump from 113); 113 openvibe-shared v4.554.0 (2026-12-27: measured 112.7, raised by pin-bump from 112.5); 112.5 openvibe-shared v4.549.0 (2026-12-27: measured 112.2, raised by pin-bump from 111.5); 111.5 openvibe-shared v4.547.0 (2026-12-27: measured 111.5, raised by pin-bump from 85); 85 openvibe-shared v4.518.0 (2026-12-25: measured 84.6, raised by pin-bump from 84.5); 84.5 openvibe-shared v4.515.0 (2026-12-24: measured 84.3, raised by pin-bump from 83.5); 83.5 (2026-12-16: measured 83.2 with the facet count's space, UI note #1475); 83 openvibe-shared v4.442.0 (2026-12-15: measured 82.8, raised by pin-bump from 82.7); 82.7 (2026-12-13: 44 px facets on a touch screen, note #846; measured 82.7); 81.5 openvibe-shared v4.345.0 (2026-11-28: measured 81.3, raised by pin-bump from 81); 81 openvibe-shared v4.291.0 (2026-11-17: measured 80.7, raised by pin-bump from 73.5); 73.5 openvibe-shared v4.259.0 (2026-11-15: measured 73.1, raised by pin-bump from 73); 73 openvibe-shared v4.256.0 (2026-11-14: measured 73, raised by pin-bump from 72); 72 openvibe-shared v4.248.0 (2026-11-14: measured 71.8, raised by pin-bump from 69.5); 69.5 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 60.5 openvibe-shared v4.228.0 (2026-11-12: measured 60.2, raised by pin-bump from 53.7); 53.7: measured 48.7 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 23.5, // 23.5 openvibe-shared v4.604.0 (2027-01-02: measured 23.1, raised by pin-bump from 23); 23 openvibe-shared v4.576.0 (2026-12-29: measured 22.8, raised by pin-bump from 21); 21 openvibe-shared v4.559.0 (2026-12-28: measured 20.6, raised by pin-bump from 20.5); 20.5 openvibe-shared v4.547.0 (2026-12-27: measured 20.1, raised by pin-bump from 15.2); 15.2 (2026-12-16: six home counters as 3×2 on tablets, notes #1049/#1858; measured 15.0); 14.9 (2026-12-13: the touch facets, note #846; measured 14.9); 14.5 openvibe-shared v4.291.0 (2026-11-17: measured 14.4, raised by pin-bump from 13.5); 13.5 openvibe-shared v4.256.0 (2026-11-14: measured 13.1, raised by pin-bump from 13); 13 openvibe-shared v4.248.0 (2026-11-14: measured 12.9, raised by pin-bump from 12.5); 12.5 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 11.5 openvibe-shared v4.228.0 (2026-11-12: measured 11.5, raised by pin-bump from 11.4); 11.3 with the home's picture (the newest listing as a stack of cards), 2026-11-10; before: 10.4 with 2026-11-01: phone table cards (+1.3 KB raw) (2026-11-01); raised from 10 on 2026-10-31, with the measured page: 45.6 KB raw / 10.1
    externalFiles: 0,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', WORK_PGLITE_DIR: pgliteDir,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (WORK_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
