'use strict';

// A bounded, store-local cache for public aggregate figures, not listing bodies. Once warm, a request gets the
// last successful value immediately; a single refresh per key starts in the background at most every three minutes.
// A cold reader joins the initial read. A failed refresh keeps the last good counts and retries after a short delay.
const FIGURES_MS = Math.max(0, Number(process.env.WORK_LANDING_CACHE_MS ?? (process.env.NODE_ENV === 'production' ? 180_000 : 0)) || 0);
const MAX_ENTRIES = 512;
const caches = new WeakMap();

function figures(s, key, load, { now = Date.now, ttlMs = FIGURES_MS } = {}) {
    if (!(ttlMs > 0)) return Promise.resolve().then(load);
    let cache = caches.get(s);
    if (!cache) { cache = new Map(); caches.set(s, cache); }
    let entry = cache.get(key);
    if (!entry) entry = { value: undefined, until: 0, pending: null };
    cache.delete(key);
    cache.set(key, entry);
    if (!entry.pending && now() >= entry.until) {
        entry.pending = Promise.resolve().then(load).then(value => {
            entry.value = value;
            entry.until = now() + ttlMs;
            entry.pending = null;
            return value;
        }, err => {
            entry.pending = null;
            if (entry.value !== undefined) {
                entry.until = now() + Math.min(ttlMs, 30_000);
                return entry.value;
            }
            if (cache.get(key) === entry) cache.delete(key);
            throw err;
        });
    }
    // Never evict an in-flight read: another request for that key should join, not start a duplicate.
    for (const [old, e] of cache) {
        if (cache.size <= MAX_ENTRIES) break;
        if (old !== key && !e.pending) cache.delete(old);
    }
    return entry.value !== undefined ? Promise.resolve(entry.value) : entry.pending;
}
module.exports = { figures, FIGURES_MS };
