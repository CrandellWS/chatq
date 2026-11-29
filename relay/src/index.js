// src/index.js
// Router for the Kick Relay Worker. Stateless: tokens are never stored server-side.
// Every response carries security headers; CORS headers only for allow-listed origins.
// Unknown routes (and wrong methods) get 404 with an empty body.

import { KICK, kickBase } from './kick.js';
import { handleExchange, handleRefresh, handleRevoke } from './auth.js';
import { handleWebhook } from './webhook.js';
import { handleMe, handleSubscribe, handleUnsubscribe, handleSend, subscribeMode } from './channel.js';
import { json, empty, isOriginAllowed, corsHeaders, baseHeaders, limiter, clientIp, v, sendEnabled, ipTag } from './limits.js';

export { Hub } from './hub.js';

const ROUTES = new Set([
  'GET /config',
  'POST /auth/exchange',
  'POST /auth/refresh',
  'POST /auth/revoke',
  'GET /me',
  'POST /subscribe',
  'POST /unsubscribe',
  'POST /send',
  'GET /ws',
]);
const PATHS = new Set([...ROUTES].map((r) => r.split(' ')[1]));
// Per-IP limited sets. Review fix M1: the bearer routes (/me, /subscribe,
// /unsubscribe, /send) are per-IP limited too, not only per broadcaster.
const PER_IP_AUTH = new Set(['/auth/exchange', '/auth/refresh', '/auth/revoke']);
const PER_IP_API = new Set(['/me', '/subscribe', '/unsubscribe', '/send']);

function handleConfig(env, origin) {
  let idBase = KICK.ID_BASE_DEFAULT;
  let apiBase = KICK.API_BASE_DEFAULT;
  try {
    idBase = kickBase(env, 'id');
    apiBase = kickBase(env, 'api');
  } catch {
    return json(500, { error: 'not_configured', status: 500 }, origin, env);
  }
  // Public values only. No secrets.
  return json(200, {
    v: 1,
    client_id: env.KICK_CLIENT_ID || null,
    redirect_uri: env.REDIRECT_URI || null,
    scopes: { default: KICK.SCOPES_DEFAULT, send: KICK.SCOPE_SEND },
    subscribe_mode: subscribeMode(env),
    // Review fix L2: the operator's server-side send switch (default OFF).
    send_enabled: sendEnabled(env),
    id_base: idBase,
    api_base: apiBase,
  }, origin, env);
}

async function handleWs(request, env, url) {
  if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return empty(426);
  const rl = limiter('ws', v(env, 'RL_WS_PER_MIN')).take(clientIp(request));
  if (!rl.ok) return new Response(null, { status: 429, headers: { ...baseHeaders(), 'retry-after': String(rl.retryAfter) } });
  // The broadcaster id is public and only selects the Hub; the socket is NOT
  // trusted until it proves ownership with {type:"auth", token} (first message).
  const bidRaw = url.searchParams.get('bid') || '';
  if (!/^\d{1,15}$/.test(bidRaw) || Number(bidRaw) <= 0) return empty(400);
  const stub = env.HUB.get(env.HUB.idFromName(`b:${Number(bidRaw)}`));
  // x-kr-ip is set HERE from CF-Connecting-IP (a client cannot inject it: only
  // the headers listed below are copied). It is a short hash, kept in memory only.
  const headers = new Headers({ upgrade: 'websocket', 'x-kr-bid': String(Number(bidRaw)), 'x-kr-ip': await ipTag(clientIp(request)) });
  for (const h of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'connection']) {
    const val = request.headers.get(h);
    if (val) headers.set(h, val);
  }
  return stub.fetch(new Request('https://hub.internal/connect', { method: 'GET', headers }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === '/webhook') {
      if (method !== 'POST') return empty(404);
      try {
        return await handleWebhook(request, env);
      } catch {
        return empty(500);
      }
    }

    const origin = request.headers.get('origin');
    if (method === 'OPTIONS') {
      if (!PATHS.has(path)) return empty(404);
      if (!isOriginAllowed(origin, env)) return empty(403);
      return new Response(null, { status: 204, headers: { ...baseHeaders(), ...corsHeaders(origin, env) } });
    }
    if (!ROUTES.has(`${method} ${path}`)) return empty(404);
    if (path === '/config') return handleConfig(env, origin);

    // Every other browser-facing route requires an allow-listed Origin (missing = rejected).
    if (!isOriginAllowed(origin, env)) return json(403, { error: 'origin_not_allowed', status: 403 }, null, env);

    try {
      if (path === '/ws') return await handleWs(request, env, url);
      if (PER_IP_AUTH.has(path) || PER_IP_API.has(path)) {
        const [name, knob] = PER_IP_AUTH.has(path) ? ['auth', 'RL_AUTH_PER_MIN'] : ['api', 'RL_API_PER_MIN'];
        const rl = limiter(name, v(env, knob)).take(clientIp(request));
        if (!rl.ok) return json(429, { error: 'rate_limited', status: 429, retry_after: rl.retryAfter }, origin, env, { 'retry-after': String(rl.retryAfter) });
      }
      switch (path) {
        case '/auth/exchange': return await handleExchange(request, env, origin);
        case '/auth/refresh': return await handleRefresh(request, env, origin);
        case '/auth/revoke': return await handleRevoke(request, env, origin);
        case '/me': return await handleMe(request, env, origin);
        case '/subscribe': return await handleSubscribe(request, env, origin);
        case '/unsubscribe': return await handleUnsubscribe(request, env, origin);
        case '/send': return await handleSend(request, env, origin);
        default: return empty(404);
      }
    } catch {
      // Never echo error details (they could contain request data).
      return json(500, { error: 'internal', status: 500 }, origin, env);
    }
  },
};
