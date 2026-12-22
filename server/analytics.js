'use strict';

/**
 * Server request analytics for OpenVibe.Work (plan-analytics-1219 P1, module 1).
 *
 * One bounded event per finished request, posted to Network's P1 ingest (`network.analytics.ingest`)
 * through openvibe-sdk/analytics. Off unless ANALYTICS_INGEST_URL is set: a missing 32-byte
 * ANALYTICS_VISITOR_KEY or OAuth service-token credentials turns the collector off with one warning,
 * never the service. Restore drills (WORK_DRILL=1) start nothing. The collector hashes visitor
 * identity itself (daily-rotating salted HMAC); no raw IP or user agent enters the queue, and an
 * account is never named without an identify hook. Turning it on for real is the operator's step:
 * Network's ingest grant for Work's principal, then ANALYTICS_INGEST_URL +
 * ANALYTICS_VISITOR_KEY in Work's env.
 */
const { collect } = require('openvibe-sdk/analytics');

const SITE = 'openvibe.work';
const INGEST_SCOPE = 'network.analytics.ingest';

/** Cached client-credentials tokens (same shape as openvibe-contracts serviceAuth.createTokenClient). */
function createTokenClient({ tokenUrl, clientId, clientSecret, audience, scope, fetchImpl = globalThis.fetch, timeoutMs = 5000 }) {
    let cached = null;
    let inflight = null;
    let generation = 0;
    async function fetchToken(gen) {
        const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, audience });
        if (scope) body.set('scope', Array.isArray(scope) ? scope.join(' ') : scope);
        const res = await fetchImpl(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body,
            signal: AbortSignal.timeout(timeoutMs),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || !json.access_token) {
            const err = new Error(`token endpoint ${res.status}: ${(json && (json.error_description || json.error)) || 'no token'}`);
            err.status = res.status;
            throw err;
        }
        const entry = { token: json.access_token, exp: Date.now() + (Number(json.expires_in) || 300) * 1000 };
        if (gen === generation) cached = entry;
        return entry.token;
    }
    async function getToken() {
        if (cached && cached.exp - 60_000 > Date.now()) return cached.token;
        if (!inflight) {
            const gen = generation;
            inflight = fetchToken(gen).finally(() => { if (gen === generation) inflight = null; });
        }
        return inflight;
    }
    /** Drop the cached token (an ingest 401 means it was revoked/rotated); the next send fetches a fresh one. */
    function invalidate() {
        generation++;
        cached = null;
        inflight = null;
    }
    return { getToken, invalidate };
}

/** The full static route template (mount prefix + Express route path), or null for an unmatched route. */
function fullRouteTemplate(req) {
    const routePath = req && req.route ? req.route.path : null;
    if (typeof routePath !== 'string' || !routePath) return null;
    const base = typeof req.baseUrl === 'string' ? req.baseUrl.replace(/\/+$/, '') : '';
    const path = routePath.startsWith('/') ? routePath : `/${routePath}`;
    if (!base) return path;
    return path === '/' ? base : `${base}${path}`;
}

/** The proxy address only from the loopback nginx (never from a direct caller); the SDK hashes it itself. */
function clientIp(req) {
    const remote = req && req.socket ? req.socket.remoteAddress : '';
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    const forwarded = req && req.headers ? req.headers['x-forwarded-for'] : '';
    if (loopback && typeof forwarded === 'string') {
        const first = forwarded.split(',')[0].trim();
        if (first && first.length <= 64) return first;
    }
    return remote || undefined;
}

/**
 * @returns {null | Function} the SDK collector middleware (with .stats/.flush/.stop), or null when off.
 */
function createAnalyticsCollector({ env = process.env, config = null, fetchImpl = globalThis.fetch, log = console } = {}) {
    const source = env || {};
    const analyticsConfig = config && config.analytics ? config.analytics : null;
    const drill = analyticsConfig ? !!analyticsConfig.drill : /^(1|true|yes|on)$/i.test(String(source.WORK_DRILL || ''));
    if (drill) return null;
    const ingestRaw = analyticsConfig ? analyticsConfig.ingestUrl : source.ANALYTICS_INGEST_URL;
    const ingestUrl = String(ingestRaw || '').trim().replace(/\/+$/, '');
    if (!ingestUrl) return null;
    // Use Work's resolved configuration (OV_OAUTH_CLIENT_ID defaults to 'work', OV_NETWORK_INTERNAL_URL to
    // http://127.0.0.1:4000); the documented setup works without restating those defaults in the environment.
    const oauth = config && config.oauth ? config.oauth : null;
    const clientId = String(oauth && oauth.clientId !== undefined && oauth.clientId !== '' ? oauth.clientId : (source.OV_OAUTH_CLIENT_ID || 'work')).trim();
    const clientSecret = String(oauth && oauth.clientSecret !== undefined ? oauth.clientSecret : (source.OV_OAUTH_CLIENT_SECRET || '')).trim();
    const networkRaw = config && config.networkInternalUrl !== undefined ? config.networkInternalUrl : (source.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000');
    const networkInternalUrl = String(networkRaw || '').trim().replace(/\/+$/, '');
    if (!clientId || !clientSecret || !networkInternalUrl) {
        log.warn('[Analytics] collector off: ANALYTICS_INGEST_URL is set but Work has no OAuth client id/secret / Network internal URL');
        return null;
    }
    const visitorKey = String((analyticsConfig ? analyticsConfig.visitorKey : source.ANALYTICS_VISITOR_KEY) || '').trim();
    if (!visitorKey) {
        log.warn('[Analytics] collector off: ANALYTICS_INGEST_URL is set but ANALYTICS_VISITOR_KEY is not');
        return null;
    }
    try {
        const tokens = createTokenClient({
            tokenUrl: `${networkInternalUrl}/oauth/token`,
            clientId,
            clientSecret,
            audience: 'openvibe.network',
            scope: INGEST_SCOPE,
            fetchImpl,
        });
        const sameEndpoint = (url) => {
            try {
                const a = new URL(String(url));
                const b = new URL(ingestUrl);
                return a.origin === b.origin && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
            } catch { return String(url).replace(/\/+$/, '') === ingestUrl; }
        };
        const ingestFetch = async (url, init) => {
            const res = await fetchImpl(url, init);
            // A revoked/rotated service token answers 401: invalidate the cache so the next batch gets a new token.
            if (res && res.status === 401 && sameEndpoint(url)) tokens.invalidate();
            return res;
        };
        return collect({
            site: SITE,
            ingestUrl,
            fetch: ingestFetch,
            visitorKey,
            clientIp,
            describeRequest: (req) => ({ route: fullRouteTemplate(req) }),
            getServiceToken: async () => {
                const token = await tokens.getToken();
                if (typeof token !== 'string' || !token || /\s/.test(token)) throw new Error('analytics service token unavailable');
                return token;
            },
        });
    } catch (e) {
        log.warn(`[Analytics] collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, createTokenClient, fullRouteTemplate, SITE, INGEST_SCOPE };
