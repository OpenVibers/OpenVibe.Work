'use strict';
// A remote job's card says Remote once (12-16, Codex's UI note #1374: "Social Media Manager:in (gn)" showed Remote as its
// green chip and again as its place). The chip says remote; the place keeps what is left, and nothing when nothing is.
const assert = require('assert');
const { placeOf } = require('../server/render/listing');
assert.strictEqual(placeOf({ location: 'Remote', remote: true }), '');
assert.strictEqual(placeOf({ location: 'Remote, Germany', remote: true }), 'Germany');
assert.strictEqual(placeOf({ location: 'Berlin (Remote)', remote: true }), 'Berlin');
assert.strictEqual(placeOf({ location: 'Hybrid remote, London', remote: true }), 'Hybrid, London');
assert.strictEqual(placeOf({ location: 'Remote, Germany', remote: false }), 'Remote, Germany', 'a job not marked remote keeps its words');
assert.strictEqual(placeOf({ location: 'Leeds', remote: true }), 'Leeds');
console.log('remote-once: a remote job says Remote once, as its chip');
