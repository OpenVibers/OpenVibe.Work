'use strict';

/**
 * The boards send a listing's description as HTML. We never republish it: we store a short plain-text excerpt and
 * link back to the listing for the rest. These are the two steps that make that safe — strip the markup, then cut on
 * a word boundary — and they are deliberately conservative: script and style content goes with the tags, and anything
 * that still looks like markup after the strip is removed rather than shown.
 */

const EXCERPT_CHARS = 300;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#34': '"', '#38': '&', '#60': '<', '#62': '>' };

/** UTF-8 read as Latin-1 ("fÃ¼r" for "für") and a stray Â left by a mangled entity in a board's title. */
function repairText(value) {
    let s = String(value == null ? '' : value);
    // Convert only runs that are unmistakably double-encoded UTF-8: Ã/Â followed by a continuation byte, or the
    // three-character Windows-1252 punctuation forms (â€“ etc.). Correct German/Portuguese text without these runs is untouched.
    s = s.replace(/(?:Ã[\u0080-\u00BF]|Â[\u0080-\u00BF]|â€[\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u02C6\u02DC\u2013\u2014\u2018\u2019\u201A\u201C\u201D\u201E\u2020\u2021\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]+)+/g, (m) => {
        try { const fixed = Buffer.from(m, 'latin1').toString('utf8'); return fixed.includes('\uFFFD') ? m : fixed; } catch { return m; }
    });
    // A lone Ã/Â at the end is a mangled entity, not a letter: Argh."Â" on an Arbeitnow title.
    s = s.replace(/\s*[ÂÃ]\s*$/u, '').replace(/\s{2,}/g, ' ');
    return s;
}

function decode(text) {
    return String(text).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, body) => {
        const key = body.toLowerCase();
        if (Object.prototype.hasOwnProperty.call(ENTITIES, key)) return ENTITIES[key];
        if (key[0] === '#') {
            const code = key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
            // Only real, printable code points: a control character or a surrogate is not text anyone wrote.
            if (Number.isFinite(code) && code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
                try { return String.fromCodePoint(code); } catch { return ' '; }
            }
        }
        return ' ';
    });
}

/** The description as plain text: no tags, no script or style content, whitespace collapsed. */
function stripOnce(s) {
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');
    // A script or style element's content is code, not prose; drop it with its tags.
    s = s.replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
    // Block boundaries become a space so words either side do not run together.
    s = s.replace(/<\/?(br|p|div|li|ul|ol|tr|td|th|h[1-6]|section|article|header|footer|blockquote|pre|figure|hr)\b[^>]*>/gi, ' ');
    s = s.replace(/<[^>]*>/g, ' ');
    return repairText(decode(s));
}

function stripHtml(html) {
    let s = stripOnce(String(html == null ? '' : html));
    // Some boards send their HTML escaped (Arbeitnow: "&lt;div class=&quot;…&quot;&gt;&lt;p&gt;…"): one decode brings the
    // markup back, so it is stripped a second time. Two passes at most: a third layer is not a description.
    // Only real HTML tags count as markup coming back; "&lt;ok&gt;" in prose stays the text "ok".
    if (/<\/?(p|div|span|br|ul|ol|li|a|b|i|em|strong|h[1-6]|table|tr|td|section|article|blockquote|pre|code|img|hr|script|style)\b[^>]*>/i.test(s)) s = stripOnce(s);
    // An unmatched '<' left by broken markup is not something a listing should show.
    s = s.replace(/<[^>]*$/g, ' ').replace(/[<>]/g, ' ');
    // A block boundary turned into a space can land before the sentence's own stop ("Operations . Deine Aufgaben" on
    // the home, 2026-11-02): no space before a full stop or comma that ends a word (".NET" keeps its dot).
    return s.replace(/\s+/g, ' ').replace(/ ([.,])(?=\s|$)/g, '$1').trim();
}

/** The excerpt: the first ~300 characters of the plain text, cut on a word, with a trailing ellipsis. */
function excerpt(html, max = EXCERPT_CHARS) {
    const text = stripHtml(html);
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    const at = cut.lastIndexOf(' ');
    return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.\-–—]+$/, '')}…`;
}

module.exports = { stripHtml, excerpt, repairText, EXCERPT_CHARS };
