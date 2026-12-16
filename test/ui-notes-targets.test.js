'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'pages.js'), 'utf8');
assert.ok(pages.includes('id="q" name="q" value="${filters.q}" placeholder="Job title, skill, company" maxlength="120" data-ov-trending="off"'), 'job search keeps its own stable prompt');
assert.ok(pages.includes('id="cq" name="q" type="search" value="${q}" maxlength="80" placeholder="A company\'s name" data-ov-trending="off"'), 'company search keeps a company-name prompt');
assert.ok(pages.includes('<details class="muted small"><summary>Developers</summary>'), 'the raw job API path is disclosed under Developers');
console.log('ui-notes-targets: Work stable prompts and disclosed developer path: passed');
