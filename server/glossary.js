'use strict';
/**
 * The network term registry read for Work's /glossary page (plan-link-graph-1218 piece 7):
 * Network owns the registry (GET /api/v1/terms, versioned and cached there); Rent renders
 * the index. One in-process cache: a fresh entry serves without a fetch, a failed refresh
 * serves the last good entry rather than blanking a public page, and with no entry at all
 * the failure propagates so the route answers honestly instead of inventing terms.
 * Entries without a label or an https target URL are dropped here, never rendered.
 */
class GlossaryUnavailable extends Error {}
const HTTPS = /^https:\/\//;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function cleanTerm(t) {
    if (!t || typeof t !== 'object') return null;
    const label = typeof t.label === 'string' ? t.label.trim() : '';
    const url = typeof t.url === 'string' ? t.url.trim() : '';
    if (!label || !HTTPS.test(url)) return null;
    return {
        id: typeof t.id === 'string' ? t.id : '',
        label,
        url,
        summary: typeof t.summary === 'string' ? t.summary.trim() : '',
        site: typeof t.site === 'string' ? t.site.trim() : '',
        kind: typeof t.kind === 'string' && t.kind.trim() ? t.kind.trim() : 'concept',
        aliases: Array.isArray(t.aliases) ? t.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()) : [],
    };
}

function createGlossaryClient({ networkUrl, fetchImpl = null, ttlMs = 10 * 60 * 1000, timeoutMs = 5000, now = Date.now } = {}) {
    let cache = null; // { at, version, terms }
    async function list() {
        if (cache && now() - cache.at < ttlMs) return cache;
        const fetchFn = fetchImpl || globalThis.fetch;
        try {
            const res = await fetchFn(`${networkUrl}/api/v1/terms`, {
                headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
            });
            if (!res || !res.ok) throw new Error(`terms registry answered ${res && res.status}`);
            const data = await res.json();
            if (!data || !Array.isArray(data.terms)) throw new Error('terms registry answered without a terms list');
            cache = { at: now(), version: typeof data.version === 'string' ? data.version : '',
                terms: data.terms.map(cleanTerm).filter(Boolean) };
            return cache;
        } catch (err) {
            if (cache) return cache;
            throw err;
        }
    }
    return { list };
}

// The glossary's kind order (plan-link-graph-1218 piece 2): sites first, then the things said
// about them; any other kind follows alphabetically so a new registry kind still renders.
const GLOSSARY_KINDS = [['site', 'Sites'], ['concept', 'Concepts'], ['product', 'Products'], ['service', 'Services'], ['feature', 'Features']];

/** /glossary: every term the network registry links to, grouped by kind, each linking to its best page. */
function glossaryPage({ terms = [], version = '' } = {}) {
    const byKind = new Map();
    for (const term of terms) {
        if (!byKind.has(term.kind)) byKind.set(term.kind, []);
        byKind.get(term.kind).push(term);
    }
    for (const list of byKind.values()) list.sort((a, b) => a.label.localeCompare(b.label));
    const ordered = [...GLOSSARY_KINDS.filter(([k]) => byKind.has(k)),
        ...[...byKind.keys()].filter((k) => !GLOSSARY_KINDS.some(([g]) => g === k)).sort().map((k) => [k, k])];
    if (!ordered.length) {
        return '<h1>Glossary</h1><p>Nothing is in the network glossary yet. When the term registry has entries, they will be listed here.</p>';
    }
    const row = (t) => `<dt><a href="${esc(t.url)}">${esc(t.label)}</a></dt>`
        + (t.summary ? `<dd>${esc(t.summary)}${t.site ? ` <span class="muted">(${esc(t.site)})</span>` : ''}</dd>` : (t.site ? `<dd class="muted">${esc(t.site)}</dd>` : ''))
        + (t.aliases && t.aliases.length ? `<dd class="muted">Also called: ${esc(t.aliases.join(', '))}</dd>` : '');
    return `<h1>Glossary</h1>
<p class="muted">${terms.length} term${terms.length === 1 ? '' : 's'} OpenVibe links to, from the network registry${version ? ` (version ${esc(version)})` : ''}. Each one links to the best page for it: a site, a docs section, a tool or a wiki article.</p>
<nav class="glossary-jumps" aria-label="Glossary sections"><ul>${ordered.map(([k, label]) => `<li><a href="#glossary-${esc(k)}">${esc(label)} (${byKind.get(k).length})</a></li>`).join('')}</ul></nav>
${ordered.map(([k, label]) => `<section><h2 id="glossary-${esc(k)}">${esc(label)}</h2><dl>${byKind.get(k).map(row).join('')}</dl></section>`).join('\n')}`;
}

module.exports = { createGlossaryClient, cleanTerm, glossaryPage, GlossaryUnavailable };
