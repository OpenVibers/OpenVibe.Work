'use strict';
// RSS, Atom and JSON Feed for the newest public job listings (seo.feedXml), ETag and 304, head links, llms Feeds line and command line.
const assert = require('assert');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { boot, check, done } = require('./helpers/boot');

/** The shell commands from llms.txt's Command line section, pointed at this test server. */
function recipesFor(llms, base) {
    const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms);
    assert.ok(block, 'llms.txt has a fenced Command line shell block');
    const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
    assert.strictEqual(commands.length, 3, 'three curl recipes');
    return commands.map((command) => command.replaceAll('https://openvibe.work', base));
}

const runRecipe = async (command) => {
    const { stdout } = await execFileAsync('sh', ['-c', command], { encoding: 'utf8' });
    return stdout;
};

const atomProblems = (xml) => {
    const out = [];
    if (!/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/.test(xml)) out.push('Atom root');
    for (const [name, re] of [['id', /<id>[^<]+<\/id>/], ['title', /<title>[^<]+<\/title>/], ['updated', /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/], ['feed author', /<author><name>OpenVibe\.Work<\/name><uri>https:\/\/openvibe\.work\/<\/uri><\/author>/]]) {
        if (!re.test(xml)) out.push(name);
    }
    for (const entry of xml.match(/<entry>[\s\S]*?<\/entry>/g) || []) {
        for (const [name, re] of [['entry id', /<id>[^<]+<\/id>/], ['entry title', /<title>[^<]+<\/title>/], ['entry link', /<link href="https:\/\/openvibe\.work\/jobs\/[^"]+"\/>/], ['entry updated', /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/]]) {
            if (!re.test(entry)) out.push(name);
        }
    }
    return out;
};

(async () => {
    const t = await boot();
    try {
        await check('empty feed: valid Atom with a feed-level author and a stable ETag', async () => {
            const a = await t.get('/feed.atom');
            const b = await t.get('/feed.atom');
            assert.strictEqual(a.status, 200, a.text);
            assert.strictEqual(a.text, b.text, 'empty feed is byte-identical between calls');
            assert.deepStrictEqual(atomProblems(a.text), []);
            assert.strictEqual(a.headers.get('cache-control'), 'public, max-age=300');
            const cached = await t.get('/feed.atom', { headers: { 'if-none-match': a.headers.get('etag') } });
            assert.strictEqual(cached.status, 304);
            const rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200);
            assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
            assert.ok(rss.text.includes('<rss version="2.0"') && !rss.text.includes('<item>'));
        });

        t.boards.add('remotive', {
            id: 1900999, url: 'https://remotive.com/remote-jobs/software-dev/hostile-1900999',
            title: 'Hostile <script>alert("xss")</script> Role', company_name: 'Escaped & Co',
            category: 'Software Development', tags: ['node'], job_type: 'full_time',
            publication_date: '2026-10-04T10:00:00', candidate_required_location: 'Remote', salary: '', description: '<p>Build safe feeds.</p>',
        });
        t.boards.add('remotive', {
            id: 1901000, url: 'https://remotive.com/remote-jobs/software-dev/expired-1901000',
            title: 'Expired Secret Role', company_name: 'Gone Ltd',
            category: 'Software Development', tags: [], job_type: 'full_time',
            publication_date: '2026-10-05T10:00:00', candidate_required_location: 'Berlin', salary: '', description: '<p>Never listed.</p>',
        });
        await t.ctx.ingest.runAll();
        await t.ctx.s.db.query("UPDATE work_listings SET expired = true WHERE title = 'Expired Secret Role'");

        await check('RSS, Atom and JSON Feed list newest public listings only, with provenance, validators and head links', async () => {
            const rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
            assert.strictEqual(rss.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(rss.headers.get('etag'));
            assert.ok(rss.text.includes('<rss version="2.0"') && rss.text.includes('<lastBuildDate>'));
            assert.ok(rss.text.includes('Hostile &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; Role at Escaped &amp; Co'), 'escaped title');
            assert.ok(rss.text.includes('https://openvibe.work/jobs/'));
            assert.ok(rss.text.includes('Listing from Remotive'));
            assert.ok(!rss.text.includes('Expired Secret Role') && !rss.text.includes('expired-1901000'), 'expired listings stay out');
            const rss304 = await t.get('/feed.xml', { headers: { 'if-none-match': rss.headers.get('etag') } });
            assert.strictEqual(rss304.status, 304);
            assert.strictEqual((await t.get('/feed.xml', { headers: { 'if-none-match': '"stale"' } })).status, 200);

            const atom = await t.get('/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers.get('content-type'), /^application\/atom\+xml/);
            assert.deepStrictEqual(atomProblems(atom.text), []);
            assert.ok(atom.text.includes('Hostile &lt;script&gt;') && !atom.text.includes('<script>alert'));
            assert.ok(atom.text.includes('Listing from Remotive'));
            assert.ok(!atom.text.includes('Expired Secret Role'));
            const atom304 = await t.get('/feed.atom', { headers: { 'if-none-match': atom.headers.get('etag') } });
            assert.strictEqual(atom304.status, 304);

            const json = await t.get('/feed.json');
            assert.strictEqual(json.status, 200, json.text);
            assert.match(json.headers.get('content-type'), /^application\/feed\+json/);
            assert.strictEqual(json.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(json.headers.get('etag'));
            const body = JSON.parse(json.text);
            assert.strictEqual(body.version, 'https://jsonfeed.org/version/1.1');
            assert.strictEqual(body.title, 'OpenVibe.Work — new job listings');
            assert.strictEqual(body.feed_url, 'https://openvibe.work/feed.json');
            assert.strictEqual(body.home_page_url, 'https://openvibe.work/jobs');
            assert.ok(body.items.length >= 1);
            assert.ok(body.items.some((it) => it.title.includes('Hostile <script>') && it.content_text.includes('Listing from Remotive')));
            assert.ok(!json.text.includes('Expired Secret Role') && !json.text.includes('expired-1901000'), 'expired listings stay out');
            assert.ok(body.items.every((it) => /^https:\/\/openvibe\.work\/jobs\//.test(it.url)));
            assert.strictEqual((await t.get('/feed.json', { headers: { 'if-none-match': json.headers.get('etag') } })).status, 304);
        });

        await check('head links on home and jobs, and llms.txt Feeds line', async () => {
            for (const path of ['/', '/jobs']) {
                const page = await t.get(path);
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes('type="application/rss+xml"') && page.text.includes('href="/feed.xml"'), `${path}: RSS link`);
                assert.ok(page.text.includes('type="application/atom+xml"') && page.text.includes('href="/feed.atom"'), `${path}: Atom link`);
                assert.ok(page.text.includes('type="application/feed+json"') && page.text.includes('href="/feed.json"'), `${path}: JSON Feed link`);
            }
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('https://openvibe.work/feed.xml'));
            assert.ok(llms.text.includes('https://openvibe.work/feed.atom'));
            assert.ok(llms.text.includes('https://openvibe.work/feed.json'));
            assert.ok(/Feeds/.test(llms.text));
            assert.ok(llms.text.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.work/api/v1/jobs?q=engineer&limit=5" | jq '.jobs | length'`));
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.work/api/v1/sources" | jq '.'`));
            assert.ok(llms.text.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.work/jobs" | head -20`));
            assert.ok(llms.text.indexOf('## Command line') < llms.text.indexOf('## Optional\n'), 'command line comes before Optional');

            // Execute the exact recipe lines from llms.txt against this booted server.
            t.boards.add('remotive', {
                id: 1901001, url: 'https://remotive.com/remote-jobs/software-dev/engineer-1901001',
                title: 'Platform Engineer', company_name: 'Recipe Co',
                category: 'Software Development', tags: ['node'], job_type: 'full_time',
                publication_date: '2026-10-06T10:00:00', candidate_required_location: 'Remote', salary: '', description: '<p>Keep recipes honest.</p>',
            });
            await t.ctx.ingest.runAll();
            const [jobsCmd, sourcesCmd, markdownCmd] = recipesFor(llms.text, t.base);
            const jobsOut = await runRecipe(jobsCmd);
            assert.match(jobsOut.trim(), /^\d+$/, 'the jobs jq recipe prints a numeric count');
            assert.ok(Number(jobsOut.trim()) >= 1, 'the jobs recipe finds the test listings');
            const sourcesOut = await runRecipe(sourcesCmd);
            const sourcesJson = JSON.parse(sourcesOut);
            assert.ok(sourcesJson && typeof sourcesJson === 'object', 'the sources recipe prints JSON');
            const markdownOut = await runRecipe(markdownCmd);
            assert.ok(markdownOut.replace(/\n$/, '').split('\n').length <= 20, 'the Markdown recipe pipes through head');
            assert.match(markdownOut, /^---\n[\s\S]*title:/, 'the Markdown recipe returns a Markdown twin, not HTML');
        });
    } finally { await t.close(); }
    done();
})();
