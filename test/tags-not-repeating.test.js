'use strict';
// A source tag that repeats a chip beside it is left out (12-16, Codex's UI note #1423: Social Media Manager:in showed
// "Remote" as the green workplace chip and again as a gray tag beside Permanent).
const assert = require('assert');
const { listingItem, jobTypeLabel } = require('../server/render/listing');

const row = (extra) => ({ id: 'job_1', title: 'Social Media Manager:in', company: 'Acme', location: 'Berlin', excerpt: 'Posts.', source_key: 'x', url: 'https://example.org/j', ...extra });
const chips = (html) => (/<p class="job-chips">([\s\S]*?)<\/p>/.exec(String(html)) || [])[1] || '';

const remote = chips(listingItem(row({ remote: 1, tags: 'Remote,Marketing,Social', job_type: 'permanent' }), { source: null }));
assert.strictEqual((remote.match(/>Remote</g) || []).length, 1, `Remote once: ${remote}`);
assert.ok(remote.includes('<span class="chip chip-ok">Remote</span>'), 'the green chip stays');
assert.ok(remote.includes('>Marketing<') && remote.includes('>Social<'), 'other tags stay');

const type = jobTypeLabel('permanent');
if (type) {
    const twice = chips(listingItem(row({ remote: 0, tags: `${type},Design`, job_type: 'permanent' }), { source: null }));
    assert.strictEqual((twice.match(new RegExp(`>${type}<`, 'g')) || []).length, 1, `the type once: ${twice}`);
}

const onsite = chips(listingItem(row({ remote: 0, tags: 'Remote', job_type: '' }), { source: null }));
assert.ok(onsite.includes('chip-tag">Remote<'), 'a Remote tag stays when there is no Remote chip');
console.log('tags-not-repeating: a tag that repeats the Remote or type chip is left out');
