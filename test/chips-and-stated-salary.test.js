'use strict';
// Two Work notes (12-16, Codex's UI notes):
//   #1475  a filter chip is inline-flex, which dropped the space before its count ("Remote2,847"): the count has its own
//          margin (Chrome at 390 px: 0 px between label and count before, 5 px after);
//   #1469  "Salary not listed by the employer" over an excerpt saying "Salary up to £85,000 DOE": with no salary field, a
//          figure the listing's text states after a pay word is quoted, marked as from the text.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { salaryLine } = require('../server/render/listing');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
assert.match(css, /\.facet-n \{ color: var\(--text-muted, #7386a3\); margin-inline-start: \.4em; \}/);
const line = (excerpt, salary = '') => String(salaryLine({ excerpt, salary })).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
assert.strictEqual(line('Clinical Director, London. Salary up to £85,000 DOE. Lead our team.'), "Salary: up to £85,000 DOE (from the listing's text)");
assert.strictEqual(line('We pay $25 per hour for weekend shifts.'), "Salary: $25 per hour (from the listing's text)");
assert.strictEqual(line('Salary: £30k - £35k plus pension.'), "Salary: £30k - £35k (from the listing's text)");
assert.strictEqual(line('Rate of €450 a day, 6 months.'), "Salary: €450 a day (from the listing's text)");
assert.strictEqual(line('Raised $20 million in funding last year.'), 'Salary not listed by the employer', 'money that is not pay');
assert.strictEqual(line('Competitive pay and benefits.'), 'Salary not listed by the employer');
// Plan card 94: a board figure the text disputes no longer wins; the text's figure is shown and the board's beside it.
assert.strictEqual(line('Salary up to £85,000', '£70,000 - £80,000'), "Salary: up to £85,000 (from the listing's text; the board says £70,000 - £80,000, which does not match)");
assert.strictEqual(line('Salary up to £80k', '£70,000 - £80,000'), 'Salary: £70,000 - £80,000', 'a board field the text agrees with wins');
console.log('chips-and-stated-salary: counts spaced, a stated salary quoted');
