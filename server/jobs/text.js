'use strict';

/**
 * The boards send a listing's description as HTML. We never republish it: we store a short plain-text excerpt and
 * link back to the listing for the rest. These are the two steps that make that safe — strip the markup, then cut on
 * a word boundary — and they are deliberately conservative: script and style content goes with the tags, and anything
 * that still looks like markup after the strip is removed rather than shown.
 */

const EXCERPT_CHARS = 300;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#34': '"', '#38': '&', '#60': '<', '#62': '>' };

/**
 * Repair text that a board double-encoded: UTF-8 bytes read as Latin-1/Windows-1252 ("fÃ¼r" for "für", "â€“" for
 * "–"). A run is changed only when its bytes decode as valid UTF-8 and re-encode to exactly those bytes, so valid
 * text such as "IRMÃ" is left alone. A lone trailing "Â" after whitespace is a mangled entity, not a letter.
 */
const CP1252 = { '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f };
function mojibakeBytes(run) {
    const out = [];
    for (const ch of String(run)) {
        const cp = ch.codePointAt(0);
        if (cp <= 0xff) out.push(cp);
        else if (Object.prototype.hasOwnProperty.call(CP1252, ch)) out.push(CP1252[ch]);
        else return null;
    }
    return Buffer.from(out);
}
function repairRun(run) {
    const bytes = mojibakeBytes(run);
    if (!bytes) return run;
    const fixed = bytes.toString('utf8');
    if (fixed.includes('\uFFFD') || !Buffer.from(fixed, 'utf8').equals(bytes)) return run;
    return fixed;
}
function repairText(value) {
    const s = String(value == null ? '' : value);
    return s
        .replace(/(?:Ã[\u0080-\u00BF]|Â[\u0080-\u00BF]|â€[\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u02C6\u02DC\u2013\u2014\u2018\u2019\u201A\u201C\u201D\u201E\u2020\u2021\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]+)+/gu, repairRun)
        .replace(/\s{2,}/g, ' ');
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

/**
 * The first `n` UTF-16 units of `t`, never ending inside a character as a reader sees it (a grapheme): not half of an
 * emoji's surrogate pair, not a letter without its accent, not one half of a flag, a family emoji without its last
 * member, a thumb without its skin tone or a Hangul syllable without its final jamo. Text with no space to cut on
 * (Japanese, a run of emoji) reaches this cut, and a reader shows a broken piece as a box or as another emoji.
 */
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
function cutWhole(t, n) {
    let end = 0;
    for (const { index, segment } of GRAPHEMES.segment(t)) {
        if (index + segment.length > n) break;
        end = index + segment.length;
    }
    return t.slice(0, end);
}

/** Cut on a word when one is near, else on a whole character, without trailing punctuation. */
const cutOnWord = (cut, max) => {
    const at = cut.lastIndexOf(' ');
    return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.\-–—…]+$/, '');
};

/** The excerpt: the first ~300 characters of the plain text, cut on a word, with a trailing ellipsis. */
function excerpt(html, max = EXCERPT_CHARS) {
    const text = stripHtml(html);
    if (text.length <= max) return text;
    return `${cutOnWord(cutWhole(text, max), max)}…`;
}

/**
 * Plain text in at most `max` UTF-16 units (what JSON and the shared feed checks count), "…" included when it is cut:
 * whitespace collapsed, a lone surrogate dropped, cut on a word or a whole character, so a cut never looks complete.
 */
function clip(value, max) {
    const t = String(value == null ? '' : value)
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
        .replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    if (max < 2) return '';
    return `${cutOnWord(cutWhole(t, max - 1), max)}…`;
}

module.exports = { stripHtml, excerpt, clip, repairText, EXCERPT_CHARS };
