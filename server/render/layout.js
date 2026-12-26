'use strict';

/**
 * Page shell. Every page is server-rendered through openvibe-shared/shell and is complete without JavaScript:
 *   - <head>: title, description, canonical, robots (pages are noindex unless they say otherwise), Open Graph/Twitter,
 *     JSON-LD (openvibe-shared/seo), plus this service's extras: the shared app icon, the stylesheet, the boost marker
 *   - the OpenVibe Frame: theme-loader, web-runtime, navbar and footer scripts (the shell boots the
 *     navbar; the footer is initialised below), a <noscript> navigation bar and the server-rendered footer
 *   - the product's own script only where a page offers an in-browser convenience
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
const fs = require('fs');
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const seo = require('openvibe-shared/seo');
const frame = require('openvibe-shared/frame');
const shell = require('openvibe-shared/shell');
const cache = require('openvibe-shared/cache-policy');
const { html, raw, esc } = require('./html');
const { foldBlock } = require('./short');
const { TWIN_PATH_RE } = require('../agent-pages');
const { linkHeaderTags } = require('openvibe-shared/agent-layer');

const NETWORK_URL = 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Work';
const TAGLINE = 'Find work on open job boards.';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
// The product's own places: the main ones carry an icon (phones get them as the bottom tab bar), the rest fold into
// the navbar's More (Shared 4.22). Search is the navbar's magnifier and What shipped is the footer's.
const NAV = [
    { label: 'Jobs', href: '/jobs', icon: 'id' },
    { label: 'Applications', href: '/applications', icon: 'steps', signedIn: true },
    { label: 'Sources', href: '/sources', icon: 'link', more: true },
    { label: 'API', href: '/docs', icon: 'code', more: true },
];

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

/**
 * o: title, description, body (html), viewer, config, path, index (default false), scripts [rel],
 *    canonical (a path; default this page's own without its query),
 *    crumbs [{ label, href }], jsonLd [nodes] (serialised by openvibe-shared/seo), styles [openvibe-shared stylesheet names], localStyles [this service's own extra stylesheets under public/, e.g. css/applications.css]
 */
function renderPage(o) {
    const viewer = o.viewer || { kind: 'anonymous' };
    const signedIn = viewer.kind === 'user';
    const pathNow = o.path || '/';
    const loginNext = encodeURIComponent(pathNow);
    // A page may name another address as its own (o.canonical): page 2 of a list, or the static page a filtered search is the same as.
    const canonical = `${o.config.baseUrl}${o.canonical || pathNow.split('?')[0]}`;
    // A public page names its Markdown twin (openvibe-shared/agent-layer); a signed-in page and a 404 do not.
    const hasTwin = TWIN_PATH_RE.test(pathNow.split('?')[0]) && o.status !== 404;
    const navLinks = NAV.filter((l) => !l.signedIn || signedIn);
    const nav = {
        service: 'work',
        apiBase: NETWORK_URL,
        links: navLinks.map((l) => ({ label: l.label, href: l.href, ...(l.icon ? { icon: l.icon } : {}), ...(l.more ? { more: true } : {}), active: pathNow === l.href || pathNow.startsWith(`${l.href}/`) })),
        appBar: [{ label: 'Home', href: '/', icon: 'home' }, { label: 'Jobs', href: '/jobs', icon: 'id' }, { label: 'Sources', href: '/sources', icon: 'link' }, { label: 'API', href: '/docs', icon: 'code' }],   // phones: the bottom tab bar (Shared 4.20)
        history: { type: 'page', title: o.title || SITE_NAME },
        silentLogin: `${o.config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        tokenUrl: '/auth/navbar-token',
        loginUrl: '/auth/login?next={path}',           // filled from the current page (boost moves between pages)
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,             // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    const footer = { service: 'work', variant: 'full', mount: '#ov-footer', brandName: SITE_NAME, updates: '/updates' };
    const account = signedIn
        ? html`Signed in as <strong>${viewer.displayName || viewer.username || 'you'}</strong> · <a href="/auth/logout?next=${loginNext}">Sign out</a>`
        : html`<a href="/auth/login?next=${loginNext}">Sign in with OpenVibe</a>`;
    const crumbs = (o.crumbs || []).length
        ? html`<nav class="crumbs" aria-label="Breadcrumbs">${o.crumbs.map((c, i) => html`${i ? ' / ' : ''}${c.href ? html`<a href="${c.href}">${c.label}</a>` : c.label}`)}</nav>`
        : '';
    const scripts = (o.scripts || []).map((rel) => html`<script src="${asset(rel)}" defer></script>`);
    return shell.page({
        name: SITE_NAME,
        lang: 'en',
        title: o.title || `${TAGLINE.replace(/\.$/, '')} · ${SITE_NAME}`,
        titleSuffix: o.title ? ` · ${SITE_NAME}` : '',
        siteName: SITE_NAME,
        // The one shared home summary (discovery DESCRIPTION, pinned by test).
        description: o.description || 'OpenVibe.Work — Find work on open job boards. Every listing names its source; searchable and free to read, no account needed.',
        canonical,
        // A public page names its Markdown twin (openvibe-shared/agent-layer).
        agentLayer: hasTwin,
        llms: '/llms.txt',
        robots: o.index ? 'index, follow' : 'noindex, nofollow',
        jsonLd: (o.jsonLd || []).filter(Boolean),
        home: '/',
        navLinks: navLinks.map((l) => ({ label: l.label, href: l.href })),
        navbar: nav,
        footer,
        head: `<meta name="referrer" content="${o.noReferrer ? 'no-referrer' : 'strict-origin-when-cross-origin'}">
${appIcon.headTags({ site: 'work' })}
<link rel="stylesheet" href="${asset('css/app.css')}">
${o.feed ? `<link rel="alternate" type="application/atom+xml" title="${esc(o.feed.title)}" href="${esc(o.feed.href)}">` : ''}
${seo.feedLinkTags({ rss: '/feed.xml', atom: '/feed.atom', json: '/feed.json', title: 'OpenVibe.Work — new job listings' })}
${(o.styles || []).map((name) => `<link rel="stylesheet" href="${esc(ovServe.url(name))}">`).join('\n')}
${(o.localStyles || []).map((rel) => `<link rel="stylesheet" href="${asset(rel)}">`).join('\n')}
${(o.inlineStyles || []).map((css) => `<style>${css}</style>`).join('\n')}
${render(scripts)}
<meta name="ov-boost" content="work@${esc(RELEASE)}">
<script src="${ovServe.url('boost.js')}" data-main="#main" defer></script>`,
        body: `<a class="skip" href="#main">Skip to content</a>
<div id="navbar-mount"></div>
<noscript><div class="account-bar" role="navigation" aria-label="Account">${render(account)}</div></noscript>
<main id="main" class="page"${o.viewOpen ? ` data-ov-view-open="${esc(o.viewOpen)}"` : ''}>
${render(crumbs)}
${render(o.body)}
${o.path === '/' ? foldBlock({
            id: 'shipped',
            bare: true,
            head: `<h2>Recently shipped on ${SITE_NAME}</h2>`,
            html: frame.shipped({ service: 'work', title: `Recently shipped on ${SITE_NAME}` }),
        }) : ''}
</main>
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the Frame is optional */ }
});
</script>`,
    });
}

function render(v) { return require('./html').render(v); }

/** Send a page; a page rendered for a signed-in person is private and never cached. */
function send(res, status, o) {
    // A page rendered for a signed-in person names them in the account bar: never shared caches.
    const personal = o.viewer && o.viewer.kind === 'user';
    if (!res.get('Cache-Control')) res.set('Cache-Control', !personal && o.cache ? o.cache : cache.htmlHeaders({ private: true }));
    res.set('Vary', 'Cookie');
    // The Link header names the same twin as the head, query included, where the site sets headers.
    if (TWIN_PATH_RE.test(String(o.path || '/').split('?')[0]) && status !== 404) {
        res.set('Link', linkHeaderTags(`${o.config.baseUrl}${o.path || '/'}`, '/llms.txt').header);
    }
    res.status(status).type('html').send(renderPage({ ...o, status }));
}

module.exports = { renderPage, send, asset, assetVersion, setRelease, SITE_NAME, NETWORK_URL, NAV, raw, html };
