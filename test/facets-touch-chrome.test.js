'use strict';
// The Jobs facets are a finger's target on a touch screen (12-13, Codex's UI note #846 at 390 px: Any, Remote and On-site
// hit 23 px). app.css in real Chrome with touch emulation: each facet link is at least 44 px tall; with a mouse it keeps
// its compact pill.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('facets-touch-chrome: skipped (no Chrome)'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body>
<div class="job-facets"><ul class="facets" aria-label="Remote"><li class="facet-label">Workplace</li><li class="on"><a href="?">Any</a></li><li><a href="?remote=true">Remote <span class="facet-n">12</span></a></li><li><a href="?remote=false">On-site <span class="facet-n">3</span></a></li></ul></div></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/app.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page);
});
const heights = `[...document.querySelectorAll('.facets a')].map((a) => Math.round(a.getBoundingClientRect().height))`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'work-facets-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        await h.eventually(async () => assert.ok(await p.evaluate("matchMedia('(pointer: coarse)').matches"), 'a touch screen'));
        const t = await p.evaluate(heights);
        assert.ok(t.every((x) => x >= 44), `every facet is 44 px on a touch screen: ${t}`);
        const d = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 700 });
        await d.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const m = await d.evaluate(heights);
        assert.ok(m.every((x) => x < 44), `compact with a mouse: ${m}`);
        console.log(`facets-touch-chrome: touch ${t}, mouse ${m}: passed`);
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
