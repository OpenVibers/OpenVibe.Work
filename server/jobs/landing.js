'use strict';

/**
 * The searches people make, as pages with their own address (2026-12-06): /jobs/in/berlin, /jobs/remote,
 * /jobs/type/internship, /jobs/field/design, and two together (/jobs/in/berlin/design, /jobs/remote/design).
 *
 * Why: a search was only ever /jobs?location=…&type=…, endless combinations of the same listings. Crawlers spent most of
 * 105,000 visits in nine days there, and Search Console listed 2,398 of them as alternates of /jobs and 381 as empty.
 * A search engine can rank "Jobs in Berlin" only when it is one page that stays.
 *
 * Which pages exist is read from the open listings, never typed in:
 *   - a city is the part of a listing's location that names it (places.js: "München" and "Munich, Bavaria" are one);
 *     countries, regions and "Remote" are not cities;
 *   - a type is one of the nine (job-types.js); a field is one of FIELDS, by the words of the title and the board's tags;
 *   - a page is offered to search engines from MIN_ONE open listings, a city from MIN_CITY, two together from MIN_PAIR. Below that it still
 *     answers (a link to it keeps working) but is noindex, and no page links to it.
 *
 * The index is one read of the table grouped by place, type and workplace, and one by field. The page's rows are found
 * with the very strings the index counted (lower(location) = ANY, lower(job_type) = ANY), so a number on a link and the
 * listings behind it cannot disagree.
 */

const { placeOf, CITIES } = require('./places');
const { slugOf } = require('./companies');
const jobTypes = require('./job-types');
const { figures } = require('./kept-figures');

const MIN_ONE = 5;
const MIN_CITY = 8;   // a city a board names a handful of times is often an office or a street
const MIN_PAIR = 10;
const PER_PAGE = 30;
const MAX_PAGES = 40;

const TYPE_NOUN = {
    'full-time': 'Full-time jobs', 'part-time': 'Part-time jobs', permanent: 'Permanent jobs', temporary: 'Temporary jobs', contract: 'Contract jobs',
    freelance: 'Freelance jobs', internship: 'Internships', apprenticeship: 'Apprenticeships', volunteer: 'Volunteer roles',
};

// A field, the name its page shows, and the words of a title or a tag that say it (lower case, whole words; English, and
// the German the largest board writes). A word that is in many fields ("manager", "lead") says none.
const FIELDS = [
    ['software-engineering', 'Software engineering', ['software engineer', 'software developer', 'software development', 'softwareentwickler', 'softwareentwicklung', 'entwickler', 'developer', 'programmer', 'programming', 'full-stack programming', 'backend', 'back-end', 'frontend', 'front-end', 'fullstack', 'full-stack', 'full stack', 'web development', 'mobile engineer', 'ios engineer', 'android engineer']],
    ['devops', 'DevOps and infrastructure', ['devops', 'devops and sysadmin', 'sre', 'site reliability', 'sysadmin', 'system administrator', 'systemadministrator', 'system and network administration', 'cloud engineer', 'platform engineer', 'infrastructure engineer', 'network engineer', 'kubernetes']],
    ['data', 'Data', ['data engineer', 'data scientist', 'data analyst', 'data science', 'data analytics', 'analytics engineer', 'datenanalyst', 'business intelligence', 'data']],
    ['ai', 'AI and machine learning', ['machine learning', 'ai engineer', 'ai', 'ml engineer', 'ml', 'deep learning', 'artificial intelligence', 'llm', 'computer vision', 'nlp', 'künstliche intelligenz']],
    ['security', 'Security', ['security engineer', 'cyber security', 'cybersecurity', 'information security', 'it-sicherheit', 'security analyst', 'penetration tester', 'infosec']],
    ['design', 'Design', ['designer', 'design', 'ux', 'ui', 'ux designer', 'product designer', 'graphic design', 'grafikdesigner', 'art director']],
    ['product', 'Product management', ['product manager', 'product owner', 'product management', 'produktmanager', 'head of product', 'product']],
    ['project-management', 'Project management', ['project manager', 'project management', 'projektmanager', 'projektleiter', 'projektmanagement', 'program manager', 'programme manager', 'scrum master']],
    ['marketing', 'Marketing', ['marketing', 'marketing manager', 'online marketing', 'marketing and communication', 'social media', 'social media manager', 'seo', 'content marketing', 'brand manager', 'performance marketing', 'growth']],
    ['writing', 'Writing and content', ['writer', 'copywriter', 'editor', 'content writer', 'technical writer', 'redakteur', 'journalist', 'copywriting', 'content creator', 'writing']],
    ['sales', 'Sales', ['sales', 'account executive', 'account manager', 'business development', 'vertrieb', 'vertriebsmitarbeiter', 'sales manager', 'sales development representative', 'sdr', 'key account manager']],
    ['customer-support', 'Customer support', ['customer support', 'customer service', 'customer success', 'kundenservice', 'kundenbetreuer', 'support engineer', 'customer experience', 'helpdesk', 'kundenberater']],
    ['finance', 'Finance and accounting', ['finance', 'accountant', 'accounting', 'buchhalter', 'finanzbuchhalter', 'controller', 'controlling', 'financial analyst', 'treasury', 'audit', 'auditor', 'tax', 'steuerfachangestellte', 'payroll']],
    ['hr', 'HR and recruiting', ['hr', 'human resources', 'recruiter', 'recruiting', 'talent acquisition', 'people operations', 'people', 'personalreferent', 'hr manager', 'hr business partner']],
    ['legal', 'Legal', ['legal', 'lawyer', 'counsel', 'legal counsel', 'paralegal', 'jurist', 'rechtsanwalt', 'compliance']],
    ['operations', 'Operations', ['operations', 'operations manager', 'business operations', 'logistics', 'logistik', 'supply chain', 'procurement', 'einkauf', 'office manager']],
    ['consulting', 'Consulting', ['consultant', 'consulting', 'berater', 'business consulting', 'unternehmensberater', 'advisory']],
    ['engineering', 'Mechanical and electrical engineering', ['mechanical engineer', 'electrical engineer', 'maschinenbau', 'elektrotechnik', 'elektroniker', 'elektriker', 'mechatroniker', 'ingenieur', 'hardware engineer', 'manufacturing engineer', 'process engineer', 'konstrukteur']],
    ['healthcare', 'Healthcare', ['nurse', 'pflegefachkraft', 'krankenpfleger', 'physician', 'doctor', 'arzt', 'ärztin', 'medical', 'clinical', 'healthcare', 'therapist', 'pharmacist']],
    ['education', 'Teaching and education', ['teacher', 'tutor', 'lehrer', 'instructor', 'education', 'erzieher', 'trainer', 'lecturer', 'teaching']],
].map(([slug, label, words]) => ({ slug, label, words, re: `(^|[^a-z0-9äöüß])(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[ -]/g, '[ -]')).join('|')})(/?in|:in|\\*in|s)?([^a-z0-9äöüß]|$)` }));
const FIELD = new Map(FIELDS.map((f) => [f.slug, f]));

// ── which parts of a location are a city ────────────────────
// Every country by name in the languages the boards write, from the runtime's own tables. A few are a city as well.
const COUNTRIES = (() => {
    const out = new Set();
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const lang of ['en', 'de', 'fr', 'nl', 'es', 'it']) {
        const names = new Intl.DisplayNames([lang], { type: 'region', fallback: 'none' });
        for (const a of A) for (const b of A) { const name = names.of(a + b); if (name) out.add(name.toLowerCase()); }
    }
    for (const city of ['singapore', 'luxembourg', 'monaco', 'gibraltar', 'singapur', 'luxemburg']) out.delete(city);
    return out;
})();
// Regions, states and provinces (a page for one would miss most of its own cities), and words that stand where a city should.
const REGIONS = new Set([
    'usa', 'us', 'u.s.', 'u.s.a.', 'uk', 'u.k.', 'gb', 'uae', 'eu', 'deu', 'che', 'nld', 'fra', 'europe', 'europa', 'european union', 'emea', 'dach', 'apac', 'latam', 'mena', 'asia', 'africa', 'america', 'americas',
    'north america', 'south america', 'latin america', 'england', 'scotland', 'wales', 'northern ireland', 'great britain', 'the netherlands', 'holland', 'czech republic', 'all france',
    // Germany
    'nrw', 'bavaria', 'bayern', 'hessen', 'hesse', 'nordrhein-westfalen', 'north rhine-westphalia', 'baden-württemberg', 'baden-wuerttemberg', 'niedersachsen', 'lower saxony', 'sachsen', 'saxony', 'sachsen-anhalt', 'saxony-anhalt',
    'thüringen', 'thuringia', 'brandenburg', 'mecklenburg-vorpommern', 'rheinland-pfalz', 'rhineland-palatinate', 'schleswig-holstein', 'saarland',
    // the Netherlands and Belgium
    'noord-holland', 'north holland', 'zuid-holland', 'south holland', 'noord-brabant', 'north brabant', 'overijssel', 'gelderland', 'flevoland', 'zeeland', 'limburg', 'friesland', 'drenthe', 'flanders', 'vlaanderen', 'wallonia',
    // France
    'île-de-france', 'ile-de-france', 'île de france', 'ile de france', 'auvergne-rhône-alpes', 'grand est', 'hauts-de-france', 'occitanie', 'bourgogne-franche-comté', 'nouvelle-aquitaine', 'pays de la loire', 'bretagne', 'brittany',
    "provence-alpes-côte d'azur", 'normandie', 'normandy', 'centre-val de loire', 'nord', 'loire-atlantique', 'rhône', 'hauts-de-seine', 'bas-rhin', 'gironde', 'haute-garonne',
    // Switzerland
    'aargau', 'basel-stadt', 'basel-landschaft', 'schwyz', 'thurgau', 'ticino', 'vaud', 'valais', 'graubünden', 'solothurn (kanton)',
    // the United States, Canada, Australia
    'california', 'texas', 'florida', 'washington state', 'massachusetts', 'illinois', 'colorado', 'georgia', 'virginia', 'north carolina', 'new jersey', 'pennsylvania', 'ohio', 'michigan', 'arizona', 'utah', 'oregon',
    'ontario', 'british columbia', 'quebec', 'alberta', 'new south wales', 'victoria', 'queensland',
    // not a place at all
    'nationwide', 'international', 'other', 'home', 'home based', 'onsite', 'on-site', 'field', 'hq', 'headquarter', 'headquarters', 'zentrale', 'hauptsitz', 'n/a', 'tbd', 'city', 'center', 'zentrum', 'außendienst', 'aussendienst', 'upline', 'best',
]);
const NOT_A_CITY = /remote|home\s?-?office|hybrid|anywhere|worldwide|global|\bonly\b|multiple|various|locations?\b|flexible|time\s?zone|weit$|\bwide$|\bregion\b|\barea\b|\bjob\b|office|distance|afstand|facility|village|farmhouse|campus|park\b|str(?:\.|aße|asse)?$|\b(?:gmbh|ag|ltd|inc|bv)\b|\d|[@:!?]/i;
// What a board puts before or after a city: "HQ Berlin", "DE-Berlin", "UK London", "Greater London", "Moorgate London", "Berlin HQ".
const AROUND = /^(?:hq|headquarters?|greater|central|downtown|de|uk|us|fr|nl|ch|at)[\s-]+(?=\p{L}{3})|\s+(?:hq|headquarters?|city|metropolitan|centre|center)$/giu;
// Names of one city that places.js does not merge, because a search for one should not have to find the other's letters.
const ALSO = new Map(Object.entries({ nyc: 'New York', 'new york city': 'New York', manhattan: 'New York', brooklyn: 'New York', sf: 'San Francisco', berne: 'Bern', luzern: 'Lucerne', 'freiburg im breisgau': 'Freiburg', 'moorgate london': 'London',
    'city of london': 'London', 'garching bei münchen': 'Garching', 'essen kettwig': 'Essen', 'schiphol-rijk': 'Schiphol', "den bosch": "'s-Hertogenbosch", 'frankfurt a. m': 'Frankfurt', 'frankfurt/main': 'Frankfurt', firenze: 'Florence', torino: 'Turin' }));
const SPELLED = new Set(CITIES.flatMap(([name, ...others]) => [name.toLowerCase(), ...others]));

// Every other spelling's address → the city's own: munchen → munich, nyc → new-york.
const ALIAS = new Map([...CITIES.flatMap(([name, ...others]) => others.map((o) => [slugOf(o), slugOf(name)])), ...[...ALSO].map(([from, to]) => [slugOf(from), slugOf(to)])].filter(([from, to]) => from !== to));

/** A location in the board's own words → the cities it names: Map(slug → name). */
function citiesOf(location) {
    const out = new Map();
    for (const part of String(location || '').split(/[,;|/•\n()]+|\s+(?:or|and|und|oder|et|&|-|–)\s+/i)) {
        const bare = part.trim();
        const low = bare.toLowerCase();
        const { key, name } = placeOf(ALSO.get(low) || (SPELLED.has(low) ? bare : bare.replace(AROUND, '')));
        const also = ALSO.get(key);
        const [k, shown] = also ? [also.toLowerCase(), also] : [key, name];
        if (!k || k.length < 3 || k.length > 40 || NOT_A_CITY.test(k) || COUNTRIES.has(k) || REGIONS.has(k)) continue;
        const slug = slugOf(k);
        if (slug.length >= 3) out.set(slug, shown);
    }
    return out;
}

// ── the index ───────────────────────────────────────────────
// The full city/field catalogue was already cached for fifteen minutes; don't increase its background work.
const INDEX_MS = Math.max(0, Number(process.env.WORK_LANDING_CACHE_MS || (process.env.NODE_ENV === 'production' ? 15 * 60_000 : 0)) || 0);
const num = (v) => (v == null ? 0 : Number(v));

async function build(s) {
    const [groups, fieldRows] = [
        await s.db.many(`SELECT lower(coalesce(location, '')) AS loc, mode() WITHIN GROUP (ORDER BY location) AS shown, lower(coalesce(job_type, '')) AS t, remote, count(*) AS n, max(first_seen_at) AS latest
                           FROM work_listings WHERE expired = false GROUP BY 1, 3, 4`),
        await s.db.many(`SELECT f.slug, lower(coalesce(w.location, '')) AS loc, w.remote, count(*) AS n, max(w.first_seen_at) AS latest
                           FROM work_listings w JOIN unnest($1::text[], $2::text[]) AS f(slug, re) ON lower(w.title) ~ f.re OR lower(coalesce(w.tags, '')) ~ f.re
                          WHERE w.expired = false GROUP BY 1, 2, 3`, [FIELDS.map((f) => f.slug), FIELDS.map((f) => f.re)]),
    ];
    const ix = { total: 0, latest: null, remote: { count: 0, latest: null }, places: new Map(), types: new Map(), fields: new Map(), pairs: new Map() };
    const add = (map, key, row, seed) => {
        const e = map.get(key) || { count: 0, latest: null, ...(seed ? seed() : {}) };
        e.count += num(row.n);
        if (row.latest && (!e.latest || row.latest > e.latest)) e.latest = row.latest;
        map.set(key, e);
        return e;
    };
    const cities = new Map();   // loc → Map(slug → name)
    const types = new Map();    // raw type → keys
    for (const g of groups) {
        ix.total += num(g.n);
        if (g.latest && (!ix.latest || g.latest > ix.latest)) ix.latest = g.latest;
        if (g.remote) { ix.remote.count += num(g.n); if (g.latest && (!ix.remote.latest || g.latest > ix.remote.latest)) ix.remote.latest = g.latest; }
        if (!cities.has(g.loc)) cities.set(g.loc, citiesOf(g.shown));
        if (!types.has(g.t)) types.set(g.t, jobTypes.mapTypes(g.t));
        const keys = types.get(g.t);
        for (const key of keys) add(ix.types, key, g, () => ({ slug: key, label: jobTypes.label(key), raw: new Set() })).raw.add(g.t);
        for (const [slug, name] of cities.get(g.loc)) {
            const e = add(ix.places, slug, g, () => ({ slug, names: new Map(), locs: new Set() }));
            e.locs.add(g.loc);
            e.names.set(name, (e.names.get(name) || 0) + num(g.n));
            for (const key of keys) add(ix.pairs, `in/${slug}/${key}`, g);
        }
        if (g.remote) for (const key of keys) add(ix.pairs, `remote/${key}`, g);
    }
    for (const row of fieldRows) {
        add(ix.fields, row.slug, row, () => ({ slug: row.slug, label: FIELD.get(row.slug).label }));
        for (const slug of (cities.get(row.loc) || new Map()).keys()) add(ix.pairs, `in/${slug}/${row.slug}`, row);
        if (row.remote) add(ix.pairs, `remote/${row.slug}`, row);
    }
    // A city's name as most of its listings write it, capital first ("berlin" alone in a lower-case board is still Berlin).
    for (const e of ix.places.values()) {
        const name = [...e.names].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
        e.name = /^\p{Ll}|^\p{Lu}{4,}$/u.test(name) ? name.toLowerCase().replace(/(^|[\s-])\p{Ll}/gu, (c) => c.toUpperCase()) : name;
        delete e.names;
    }
    return ix;
}

/** The index, built once per window and shared; past the window the old one answers while the new one is read. */
async function index(s, { now = Date.now, ttlMs = INDEX_MS } = {}) {
    return figures(s, 'landing:index', () => build(s), { now, ttlMs });
}

// ── one page ────────────────────────────────────────────────
const byCount = (a, b) => b.count - a.count || String(a.slug).localeCompare(String(b.slug));
const list = (map, min = MIN_ONE) => [...map.values()].filter((e) => e.count >= min).sort(byCount);
const placesOf = (ix, limit = Infinity) => list(ix.places, MIN_CITY).slice(0, limit);
const fieldsOf = (ix) => list(ix.fields);
const typesOf = (ix) => list(ix.types);

/** What a field or a type is called in a sentence: "Design jobs", "Internships", "Remote design jobs". */
function nounOf({ type, field, remote }) {
    const base = type ? TYPE_NOUN[type.slug] : field ? `${field.label} jobs` : 'Jobs';
    if (!remote) return base;
    return `Remote ${/^(AI|HR|DevOps)\b/.test(base) ? base : base[0].toLowerCase() + base.slice(1)}`;
}

/**
 * The address of a page → what it is, or null: { path, title, place, type, field, remote, count, latest, indexed, filters }.
 * `kind` is in, remote, type or field; `a` and `b` are the parts after it. { redirect } for a city's other spelling.
 */
function resolve(ix, kind, a, b) {
    const one = (slug) => ({ type: ix.types.get(slug) || null, field: ix.fields.get(slug) || null });
    let sel = null;
    if (kind === 'in') {
        const asked = String(a || '').toLowerCase();
        const place = ix.places.get(asked);
        if (!place) {
            const slug = ALIAS.get(asked);
            const other = slug && ix.places.has(slug) ? slug : null;
            return other ? { redirect: `/jobs/in/${other}${b ? `/${encodeURIComponent(b)}` : ''}` } : null;
        }
        sel = { place, ...(b ? one(b) : {}) };
    } else if (kind === 'remote') sel = { remote: true, ...(a ? one(a) : {}) };
    else if (kind === 'type') sel = { type: ix.types.get(a) || null };
    else if (kind === 'field') sel = { field: ix.fields.get(a) || null };
    if (!sel) return null;
    const second = kind === 'in' ? b : a;
    if (second && !sel.type && !sel.field) return null;
    if (sel.type) sel.field = null;
    const pairKey = kind === 'in' && b ? `in/${sel.place.slug}/${b}` : kind === 'remote' && a ? `remote/${a}` : null;
    const e = pairKey ? ix.pairs.get(pairKey) : sel.place || (kind === 'remote' ? ix.remote : sel.type || sel.field);
    if (!e || !e.count) return null;
    const path = pairKey ? `/jobs/${pairKey}` : kind === 'in' ? `/jobs/in/${sel.place.slug}` : kind === 'remote' ? '/jobs/remote' : `/jobs/${kind}/${a}`;
    return {
        kind, path, ...sel, count: e.count, latest: e.latest, indexed: e.count >= (pairKey ? MIN_PAIR : kind === 'in' ? MIN_CITY : MIN_ONE),
        title: `${nounOf(sel)}${sel.place ? ` in ${sel.place.name}` : ''}`,
    };
}

/** The page a search with one filter is the same as, or null: what /jobs?location=Berlin names as its canonical. */
function forFilters(ix, f) {
    const set = ['q', 'remote', 'type', 'location'].filter((k) => f[k]);
    if (!set.length || f.q || f.remote === 'false' || set.length > 2) return null;
    const type = f.type ? jobTypes.canonicalKey(f.type) : null;
    if (f.type && !type) return null;
    const hit = f.location ? (f.remote ? null : resolve(ix, 'in', slugOf(placeOf(f.location).key), type || undefined))
        : f.remote ? resolve(ix, 'remote', type || undefined) : resolve(ix, 'type', type);
    return hit && !hit.redirect && hit.indexed ? hit : null;
}

/** The SQL that finds exactly the listings the index counted for a page. */
function whereOf(sel) {
    const args = [];
    const p = (v) => { args.push(v); return `$${args.length}`; };
    const w = ['expired = false'];
    if (sel.remote) w.push('remote = true');
    if (sel.place) w.push(`lower(coalesce(location, '')) = ANY (${p([...sel.place.locs])}::text[])`);
    if (sel.type) w.push(`lower(coalesce(job_type, '')) = ANY (${p([...sel.type.raw])}::text[])`);
    if (sel.field) { const n = p(FIELD.get(sel.field.slug).re); w.push(`(lower(title) ~ ${n} OR lower(coalesce(tags, '')) ~ ${n})`); }
    return { sql: w.join(' AND '), args };
}

/** One page of it, newest first, and what can be said about the whole: new this week, remote, pay stated, who is hiring. */
async function read(s, sel, { page = 1, now = Date.now(), ttlMs, clock = Date.now } = {}) {
    const { sql, args } = whereOf(sel);
    const week = new Date(now - 7 * 86400e3).toISOString();
    // All pagination shares the figures for the same canonical SQL filters. Only the visible rows are always fresh.
    // Sort each array for the key: the index's sets may arrive in a different order on a later build.
    const key = JSON.stringify([sql, args.map(a => Array.isArray(a) ? [...a].sort() : a)]);
    const options = { ttlMs, now: clock };
    const [rows, totals, hiring] = await Promise.all([
        s.db.many(`SELECT * FROM work_listings WHERE ${sql} ORDER BY sort_at DESC, id DESC LIMIT ${PER_PAGE} OFFSET ${(page - 1) * PER_PAGE}`, args),
        figures(s, `landing:totals:${key}`, () => s.db.maybe(`SELECT count(*) AS n, count(*) FILTER (WHERE remote) AS remote, count(*) FILTER (WHERE coalesce(salary, '') <> '') AS salaried,
                           count(*) FILTER (WHERE first_seen_at > $${args.length + 1}) AS week, count(DISTINCT lower(company)) AS companies FROM work_listings WHERE ${sql}`, [...args, week]), options),
        page > 1 ? [] : figures(s, `landing:hiring:${key}`, () => s.db.many(`SELECT mode() WITHIN GROUP (ORDER BY company) AS company, count(*) AS n FROM work_listings WHERE ${sql} AND coalesce(company, '') <> ''
                                    GROUP BY lower(company) ORDER BY n DESC, 1 ASC LIMIT 10`, args), options),
    ]);
    const count = num(totals && totals.n);
    return {
        rows, count, remote: num(totals && totals.remote), salaried: num(totals && totals.salaried), week: num(totals && totals.week), companies: num(totals && totals.companies),
        hiring: hiring.map((r) => ({ company: r.company, slug: slugOf(r.company), count: num(r.n) })),
        // Cached totals may lag behind a new live page. Never make its actual rows inaccessible.
        pages: Math.min(MAX_PAGES, Math.max(rows.length ? page : 1, Math.ceil(count / PER_PAGE))),
    };
}

/** The pages beside one: [{ head, links: [{ href, label, count }] }], only ones that are offered to search engines. */
function related(ix, sel) {
    const out = [];
    const pairs = (prefix, map, label) => [...map.values()].map((e) => ({ href: `/jobs/${prefix}/${e.slug}`, label: label(e), count: (ix.pairs.get(`${prefix}/${e.slug}`) || { count: 0 }).count }))
        .filter((l) => l.count >= MIN_PAIR && l.href !== sel.path).sort((x, y) => y.count - x.count || x.label.localeCompare(y.label));
    const across = (slug) => placesOf(ix).map((e) => ({ href: `/jobs/in/${e.slug}/${slug}`, label: e.name, count: (ix.pairs.get(`in/${e.slug}/${slug}`) || { count: 0 }).count }))
        .filter((l) => l.count >= MIN_PAIR && l.href !== sel.path).sort((x, y) => y.count - x.count).slice(0, 20);
    const group = (head, links) => { if (links.length) out.push({ head, links }); };
    if (sel.place) {
        group(`Fields in ${sel.place.name}`, pairs(`in/${sel.place.slug}`, ix.fields, (e) => e.label));
        group(`Types in ${sel.place.name}`, pairs(`in/${sel.place.slug}`, ix.types, (e) => e.label));
    }
    if (sel.remote) {
        group('Remote, by field', pairs('remote', ix.fields, (e) => e.label));
        group('Remote, by type', pairs('remote', ix.types, (e) => e.label));
    }
    const second = sel.type || sel.field;
    if (second) {
        group(`${nounOf({ type: sel.type, field: sel.field })} by city`, across(second.slug));
        const rem = ix.pairs.get(`remote/${second.slug}`);
        if (!sel.remote && rem && rem.count >= MIN_PAIR) group('From anywhere', [{ href: `/jobs/remote/${second.slug}`, label: nounOf({ type: sel.type, field: sel.field, remote: true }), count: rem.count }]);
    }
    if (sel.place && !second) group('Other cities', placesOf(ix, 13).filter((e) => e.slug !== sel.place.slug).slice(0, 12).map((e) => ({ href: `/jobs/in/${e.slug}`, label: e.name, count: e.count })));
    return out;
}

/** The pages one listing belongs to, so every listing links up to them: [{ href, label }], the closest first. */
function ofListing(ix, row) {
    const out = [];
    const city = [...citiesOf(row.location)].map(([slug]) => ix.places.get(slug)).find((e) => e && e.count >= MIN_CITY);
    const text = [String(row.title || '').toLowerCase(), String(row.tags || '').toLowerCase()];
    const field = FIELDS.find((f) => text.some((t) => new RegExp(f.re).test(t)) && ix.fields.has(f.slug));
    const push = (kind, a, b) => { const r = resolve(ix, kind, a, b); if (r && r.indexed) out.push({ href: r.path, label: r.title }); };
    if (city && field) push('in', city.slug, field.slug);
    if (row.remote && field) push('remote', field.slug);
    if (city) push('in', city.slug);
    if (field) push('field', field.slug);
    if (row.remote) push('remote');
    return out.slice(0, 4);
}

/** Every page offered to search engines, for the sitemap: [{ path, latest }]. */
function all(ix) {
    const out = [];
    if (ix.remote.count >= MIN_ONE) out.push({ path: '/jobs/remote', latest: ix.remote.latest });
    for (const e of fieldsOf(ix)) out.push({ path: `/jobs/field/${e.slug}`, latest: e.latest });
    for (const e of typesOf(ix)) out.push({ path: `/jobs/type/${e.slug}`, latest: e.latest });
    for (const e of placesOf(ix)) out.push({ path: `/jobs/in/${e.slug}`, latest: e.latest });
    for (const [key, e] of [...ix.pairs].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))) if (e.count >= MIN_PAIR) out.push({ path: `/jobs/${key}`, latest: e.latest });
    return out;
}

module.exports = { index, resolve, read, related, ofListing, forFilters, all, placesOf, fieldsOf, typesOf, citiesOf, nounOf, FIELDS, MIN_ONE, MIN_CITY, MIN_PAIR, PER_PAGE, MAX_PAGES };
