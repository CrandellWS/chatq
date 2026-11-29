// src/channel.js
// Bearer-token routes: GET /me, POST /subscribe, POST /unsubscribe, POST /send.
// The access token arrives in the Authorization header, is passed through to
// fixed Kick URLs (kick.js) and is never stored or logged. The broadcaster id is
// ALWAYS derived from Kick using that token, never trusted from the request.

import {
  KICK, identify, channelSlug, listChatSubscriptionIds, createChatSubscription,
  deleteSubscription, sendChat, sentMessageId, retryAfterSeconds, kickErrorCode, isPlausibleMessageId,
} from './kick.js';
import { json, bearerToken, readJsonBody, limiter, v, sendEnabled } from './limits.js';

export function subscribeMode(env) {
  return env.SUBSCRIBE_MODE === 'direct' ? 'direct' : 'proxy';
}

function kickFailure(e, origin, env) {
  const code = e && e.message;
  if (code === 'unauthorized') return json(401, { error: 'unauthorized', status: 401 }, origin, env);
  if (code === 'forbidden') return json(403, { error: 'forbidden', status: 403 }, origin, env);
  if (code === 'rate_limited') return json(429, { error: 'rate_limited', status: 429 }, origin, env);
  return json(502, { error: 'kick_unavailable', status: 502 }, origin, env);
}

async function who(request, env, origin, opts) {
  const token = bearerToken(request);
  if (!token) return { res: json(401, { error: 'missing_token', status: 401 }, origin, env) };
  try {
    return { token, id: await identify(token, env, opts) };
  } catch (e) {
    return { res: kickFailure(e, origin, env) };
  }
}

export async function handleMe(request, env, origin) {
  const r = await who(request, env, origin, { wantScopes: true });
  if (r.res) return r.res;
  const slug = await channelSlug(r.token, env);
  return json(200, { id: r.id.broadcasterId, name: r.id.name, slug, scopes: r.id.scopes }, origin, env);
}

function perBroadcaster(name, env, knob, bid, origin) {
  const rl = limiter(name, v(env, knob)).take(`b:${bid}`);
  if (rl.ok) return null;
  return json(429, { error: 'rate_limited', status: 429, retry_after: rl.retryAfter }, origin, env, { 'retry-after': String(rl.retryAfter) });
}

export async function handleSubscribe(request, env, origin) {
  if (subscribeMode(env) === 'direct') return json(409, { error: 'direct_mode', status: 409 }, origin, env);
  const r = await who(request, env, origin, { wantScopes: false });
  if (r.res) return r.res;
  const bid = r.id.broadcasterId;
  const limited = perBroadcaster('subscribe', env, 'RL_SUBSCRIBE_PER_MIN', bid, origin);
  if (limited) return limited;
  try {
    // Idempotent: look first, create only if missing, treat "already exists" as success.
    const existing = await listChatSubscriptionIds(r.token, bid, env);
    if (existing.length) return json(200, { ok: true, already: true, broadcaster_user_id: bid }, origin, env);
    const { created } = await createChatSubscription(r.token, bid, env);
    return json(200, { ok: true, already: !created, broadcaster_user_id: bid }, origin, env);
  } catch (e) {
    return kickFailure(e, origin, env);
  }
}

export async function handleUnsubscribe(request, env, origin) {
  if (subscribeMode(env) === 'direct') return json(409, { error: 'direct_mode', status: 409 }, origin, env);
  const r = await who(request, env, origin, { wantScopes: false });
  if (r.res) return r.res;
  const bid = r.id.broadcasterId;
  const limited = perBroadcaster('subscribe', env, 'RL_SUBSCRIBE_PER_MIN', bid, origin);
  if (limited) return limited;
  // Another tab of the same broadcaster may still be listening: keep the subscription.
  // Review fix L5: a page that is closing sends {"closing":true}; its own socket
  // may not have been torn down yet, so it does not count as "another listener".
  let closing = false;
  try {
    const b = await readJsonBody(request, v(env, 'MAX_AUTH_BODY_BYTES'));
    closing = b.ok && b.obj.closing === true;
  } catch {
    closing = false;
  }
  try {
    const res = await env.HUB.get(env.HUB.idFromName(`b:${bid}`)).fetch(`https://hub.internal/count?bid=${bid}`);
    const { bound } = await res.json();
    if (bound > (closing ? 1 : 0)) return json(200, { ok: true, kept: true, reason: 'other_listeners' }, origin, env);
  } catch {
    /* if the hub cannot be asked, fall through and unsubscribe */
  }
  try {
    const ids = await listChatSubscriptionIds(r.token, bid, env);
    let removed = 0;
    for (const id of ids.slice(0, 10)) if (await deleteSubscription(r.token, id, env)) removed++;
    return json(200, { ok: true, removed }, origin, env);
  } catch (e) {
    return kickFailure(e, origin, env);
  }
}

export async function handleSend(request, env, origin) {
  // Review fix L2: the operator's server-side switch comes FIRST (default OFF),
  // before any token is looked at or any Kick call is made.
  if (!sendEnabled(env)) return json(403, { error: 'send_disabled', status: 403 }, origin, env);
  if (subscribeMode(env) === 'direct') return json(409, { error: 'direct_mode', status: 409 }, origin, env);
  const b = await readJsonBody(request, v(env, 'MAX_AUTH_BODY_BYTES'));
  if (!b.ok) return json(b.status, { error: b.error, status: b.status }, origin, env);
  const r = await who(request, env, origin, { wantScopes: true });
  if (r.res) return r.res;
  // The REAL send gate: the token's granted scopes must include chat:write.
  if (!Array.isArray(r.id.scopes) || !r.id.scopes.includes(KICK.SCOPE_SEND)) {
    return json(403, { error: 'missing_scope', status: 403 }, origin, env);
  }
  const { content, reply_to_message_id: replyTo } = b.obj;
  if (typeof content !== 'string' || content.trim().length === 0) return json(400, { error: 'invalid_request', status: 400 }, origin, env);
  if ([...content].length > KICK.CHAT_MAX_CHARS) return json(400, { error: 'content_too_long', status: 400 }, origin, env);
  if (replyTo !== undefined && replyTo !== null && !isPlausibleMessageId(replyTo)) return json(400, { error: 'invalid_request', status: 400 }, origin, env);
  const bid = r.id.broadcasterId;
  const limited = perBroadcaster('send', env, 'RL_SEND_PER_MIN', bid, origin);
  if (limited) return limited;
  let res;
  try {
    // type is forced to "user" and broadcaster_user_id to the token's own id:
    // with this tool a streamer can only post in their own channel.
    res = await sendChat(r.token, { broadcasterId: bid, content, replyTo: replyTo || null }, env);
  } catch {
    return json(502, { error: 'kick_unavailable', status: 502 }, origin, env);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.status === 429) {
    const ra = retryAfterSeconds(res.headers.get('retry-after'));
    const extra = ra !== null ? { 'retry-after': String(ra) } : {};
    return json(429, { error: 'rate_limited', status: 429, retry_after: ra }, origin, env, extra);
  }
  if (!res.ok) {
    const status = res.status >= 400 && res.status < 600 ? res.status : 502;
    return json(status, { error: kickErrorCode(body), status }, origin, env);
  }
  return json(200, { ok: true, message_id: sentMessageId(body) }, origin, env);
}
