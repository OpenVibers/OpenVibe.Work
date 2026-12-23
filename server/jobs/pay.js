'use strict';

/**
 * A listing's pay and where it comes from, decided once for the card, the listing's page, the API, the JSON-LD and the
 * Search document (plan card 94, UI note #1469).
 *
 * Two places can state the pay: the board's salary field and the listing's own text (its excerpt). Most of the time
 * they agree, or only one says anything. When both give a figure and the figures differ, the listing's own words win
 * and the board's figure is kept beside them, so a reader sees both and knows they disagree. Nothing is estimated or
 * worked out here: every text returned is a quote of the board's field or of the listing's text.
 *
 *   source  'board'         the board's field (the text agrees with it, or states no figure)
 *           'listing_text'  the listing's text (the board gave none, gave no figure, or a different figure)
 *           null            neither states a pay: unknown
 */

// A pay figure the listing's own text states, with its words around it ("up to £85,000 DOE"), after a pay word.
const STATED_PAY = /\b(?:salary|pay|compensation|wage|rate)\b[^.\n]{0,24}?((?:up to |from )?[£$€]\s?\d[\d,.]*(?:\s?[kK]\b)?(?:\s?(?:-|–|to)\s?[£$€]?\s?\d[\d,.]*(?:\s?[kK]\b)?)?(?:\s(?:per|a|an)\s(?:year|annum|hour|month|week|day)\b)?(?:\s?\+?\s?(?:DOE|OTE)\b)?)/i;

/** The pay the listing's excerpt states, in its own words, or ''. */
function statedPay(row) {
    const m = STATED_PAY.exec(String((row && row.excerpt) || ''));
    return m ? m[1].trim() : '';
}

/**
 * The money in a pay text: its currency sign (or '') and its amounts as numbers. "£30k - £35k" → { cur: '£',
 * amounts: [30000, 35000] }; "85.000 €" reads as 85000 (a dot or comma before three digits groups thousands).
 */
function figures(text) {
    const s = String(text || '');
    const cur = (s.match(/[£$€]/) || [''])[0];
    const amounts = [];
    for (const m of s.matchAll(/(\d[\d,.]*)\s?([kK]\b)?/g)) {
        const n = Number(m[1].replace(/[.,](?=\d{3}(?:\D|$))/g, '').replace(',', '.'));
        if (Number.isFinite(n) && n > 0) amounts.push(m[2] ? n * 1000 : n);
    }
    return { cur, amounts };
}

/** Two pay texts name the same money: the same currency (when both say one) and the same top figure, within 1%. */
function sameMoney(a, b) {
    if (a.cur && b.cur && a.cur !== b.cur) return false;
    const top = (f) => Math.max(...f.amounts);
    return Math.abs(top(a) - top(b)) <= 0.01 * Math.max(top(a), top(b));
}

/** The pay to show: { text, source, board, conflict }. `board` is the board's own field when it is not the text shown. */
function payOf(row) {
    const board = String((row && row.salary) || '').trim();
    const stated = statedPay(row);
    if (!board && !stated) return { text: '', source: null, board: '', conflict: false };
    if (!stated) return { text: board, source: 'board', board: '', conflict: false };
    if (!board) return { text: stated, source: 'listing_text', board: '', conflict: false };
    const b = figures(board);
    const t = figures(stated);
    if (b.amounts.length && sameMoney(b, t)) return { text: board, source: 'board', board: '', conflict: false };
    // The board's field states no figure ("Competitive") or a different one: the listing's own words, the board's beside.
    return { text: stated, source: 'listing_text', board, conflict: b.amounts.length > 0 };
}

/** The pay as the API gives it, beside the board's raw `salary` field. */
function payWire(row) {
    const p = payOf(row);
    return { text: p.text || null, source: p.source, board_text: p.board || null, conflict: p.conflict };
}

module.exports = { payOf, payWire, statedPay, figures };
