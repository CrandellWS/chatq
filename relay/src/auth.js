// src/auth.js
// Code exchange / refresh / revoke pass-through.
// The Worker SEES tokens in transit here (Kick requires the client_secret, which
// only the Worker holds). It never stores or logs them: no storage writes, no
// console output, error bodies are sanitized codes only.

import { postTokenEndpoint, tokenExchangeForm, tokenRefreshForm, tokenRevokeForm, pickTokenResponse, kickErrorCode } from './kick.js';
import { json, readJsonBody, isAuthCode, isVerifier, isTokenish, v } from './limits.js';

function configured(env) {
  return typeof env.KICK_CLIENT_ID === 'string' && env.KICK_CLIENT_ID && typeof env.KICK_CLIENT_SECRET === 'string' && env.KICK_CLIENT_SECRET && typeof env.REDIRECT_URI === 'string' && env.REDIRECT_URI;
}

async function relayTokenCall(env, origin, pathKey, form) {
  let res;
  try {
    res = await postTokenEndpoint(env, pathKey, form);
  } catch {
    return json(502, { error: 'kick_unavailable', status: 502 }, origin, env);
  }
  let body = null;
  try {
    const t = await res.text();
    body = t && t.length <= 65536 ? JSON.parse(t) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const status = res.status >= 400 && res.status < 600 ? res.status : 502;
    const extra = {};
    if (status === 429) {
      const ra = res.headers.get('retry-after');
      if (ra && /^\d{1,6}$/.test(ra)) extra['retry-after'] = ra;
    }
    return json(status, { error: kickErrorCode(body), status }, origin, env, extra);
  }
  if (pathKey === 'revoke') return json(200, { ok: true }, origin, env);
  const picked = pickTokenResponse(body);
  if (!picked) return json(502, { error: 'bad_kick_response', status: 502 }, origin, env);
  return json(200, picked, origin, env);
}

export async function handleExchange(request, env, origin) {
  if (!configured(env)) return json(500, { error: 'not_configured', status: 500 }, origin, env);
  const b = await readJsonBody(request, v(env, 'MAX_AUTH_BODY_BYTES'));
  if (!b.ok) return json(b.status, { error: b.error, status: b.status }, origin, env);
  const { code, code_verifier: codeVerifier } = b.obj;
  if (!isAuthCode(code) || !isVerifier(codeVerifier)) return json(400, { error: 'invalid_request', status: 400 }, origin, env);
  // redirect_uri from the client (if any) is IGNORED; the configured one is forced.
  const form = tokenExchangeForm({ code, codeVerifier, clientId: env.KICK_CLIENT_ID, clientSecret: env.KICK_CLIENT_SECRET, redirectUri: env.REDIRECT_URI });
  return relayTokenCall(env, origin, 'token', form);
}

export async function handleRefresh(request, env, origin) {
  if (!configured(env)) return json(500, { error: 'not_configured', status: 500 }, origin, env);
  const b = await readJsonBody(request, v(env, 'MAX_AUTH_BODY_BYTES'));
  if (!b.ok) return json(b.status, { error: b.error, status: b.status }, origin, env);
  const { refresh_token: refreshToken } = b.obj;
  if (!isTokenish(refreshToken)) return json(400, { error: 'invalid_request', status: 400 }, origin, env);
  const form = tokenRefreshForm({ refreshToken, clientId: env.KICK_CLIENT_ID, clientSecret: env.KICK_CLIENT_SECRET });
  return relayTokenCall(env, origin, 'token', form);
}

export async function handleRevoke(request, env, origin) {
  if (!configured(env)) return json(500, { error: 'not_configured', status: 500 }, origin, env);
  const b = await readJsonBody(request, v(env, 'MAX_AUTH_BODY_BYTES'));
  if (!b.ok) return json(b.status, { error: b.error, status: b.status }, origin, env);
  const { token, token_hint_type: hint } = b.obj;
  if (!isTokenish(token)) return json(400, { error: 'invalid_request', status: 400 }, origin, env);
  const form = tokenRevokeForm({ token, hint, clientId: env.KICK_CLIENT_ID, clientSecret: env.KICK_CLIENT_SECRET });
  return relayTokenCall(env, origin, 'revoke', form);
}
