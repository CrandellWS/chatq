// src/webhook.js
// POST /webhook (called by Kick). Order of checks is cheapest-first so junk is
// rejected before any signature work:
//   size cap (Content-Length) -> required headers -> header shapes ->
//   timestamp window -> isolate-local replay cache -> read body (capped) ->
//   RSA verify (cached key; refetch once on failure, rate limited) ->
//   parse JSON (only after verification) -> route to the broadcaster's Hub DO.
// Intentionally dropped events (unknown broadcaster, no listeners) return 200.

import {
  KICK, parseKickTimestamp, isPlausibleMessageId, isPlausibleSignature,
  fetchKickPublicKey, verifyKickSignature, broadcasterIdOf, toCompactEvent,
} from './kick.js';
import { empty, json, readCappedText, isJsonContentType, LruSet, v, limiter, clientIp } from './limits.js';

// Isolate-local state. The public key cache and the seen-id LRU are per isolate.
// TRADEOFF (documented): the isolate LRU is cheap but weak (other isolates do not
// share it); the Hub DO keeps the authoritative seen-id table for delivered events.
const keyState = { key: null, expiresAt: 0, lastAttempt: -Infinity, inflight: null };
const seen = new LruSet(5000);

/** Cached Kick public key, refetched at most once per PUBLIC_KEY_REFETCH_MIN_SECONDS. */
async function getKey(env, force) {
  const now = Date.now();
  if (!force && keyState.key && now < keyState.expiresAt) return keyState.key;
  if (keyState.inflight) return keyState.inflight;
  const minGapMs = v(env, 'PUBLIC_KEY_REFETCH_MIN_SECONDS') * 1000;
  // Rate limit ALL fetches: at most one per minGap, so a flood of bad signatures
  // cannot make the Worker hammer Kick's public-key endpoint.
  if (now - keyState.lastAttempt < minGapMs) return force ? null : keyState.key;
  keyState.lastAttempt = now;
  const ttlMs = v(env, 'PUBLIC_KEY_TTL_SECONDS') * 1000;
  keyState.inflight = (async () => {
    try {
      const key = await fetchKickPublicKey(env);
      keyState.key = key;
      keyState.expiresAt = Date.now() + ttlMs;
      return key;
    } catch {
      return force ? null : keyState.key; // keep using a stale key if refresh fails
    } finally {
      keyState.inflight = null;
    }
  })();
  return keyState.inflight;
}

// Review fix M3: a cheap in-Worker throttle. Every webhook request that FAILS a
// check costs its IP one token; an IP with no tokens left is rejected with 429
// before ANY other work (no body read, no crypto). Valid deliveries cost nothing.
// This is per isolate (weak against a distributed flood): the real throttle is a
// Cloudflare WAF rate-limiting rule on /webhook (see SECURITY.md).
function badLimiter(env) {
  return limiter('webhook_bad', v(env, 'RL_WEBHOOK_BAD_PER_MIN'));
}

export async function handleWebhook(request, env) {
  const ip = clientIp(request);
  const bad = badLimiter(env);
  if (!bad.peek(ip)) return empty(429);
  const res = await verifyAndRoute(request, env);
  if (res.status >= 400 && res.status !== 503) bad.take(ip);
  return res;
}

async function verifyAndRoute(request, env) {
  const H = KICK.WEBHOOK_HEADERS;
  const cap = v(env, 'MAX_WEBHOOK_BODY_BYTES');
  const cl = request.headers.get('content-length');
  if (cl !== null && (!/^\d+$/.test(cl) || Number(cl) > cap)) return empty(413);
  if (KICK.WEBHOOK_REQUIRE_JSON_CONTENT_TYPE && !isJsonContentType(request)) return empty(415);

  const id = request.headers.get(H.id);
  const ts = request.headers.get(H.timestamp);
  const sig = request.headers.get(H.signature);
  if (!id || !ts || !sig) return empty(400);
  if (!isPlausibleMessageId(id) || !isPlausibleSignature(sig)) return empty(400);

  const tms = parseKickTimestamp(ts);
  if (!Number.isFinite(tms)) return empty(400);
  const windowMs = v(env, 'REPLAY_WINDOW_SECONDS') * 1000;
  if (Math.abs(Date.now() - tms) > windowMs) return empty(400); // stale or future

  if (seen.has(id)) return empty(409); // replay (isolate-local fast path)

  const body = await readCappedText(request, cap);
  if (!body.ok) return empty(body.status);

  let key = await getKey(env, false);
  let ok = key ? await verifyKickSignature(key, id, ts, body.text, sig) : false;
  if (!ok) {
    // The key may have rotated: refetch ONCE (rate limited) and retry.
    const fresh = await getKey(env, true);
    if (fresh && fresh !== key) ok = await verifyKickSignature(fresh, id, ts, body.text, sig);
  }
  if (!ok) return empty(401);

  // Parse only AFTER verification.
  let payload;
  try {
    payload = JSON.parse(body.text);
  } catch {
    return empty(400);
  }
  const bid = broadcasterIdOf(payload);
  if (bid === null) return json(200, { dropped: 'unknown_broadcaster' });
  const ev = toCompactEvent(payload);

  let res;
  try {
    const stub = env.HUB.get(env.HUB.idFromName(`b:${bid}`));
    res = await stub.fetch('https://hub.internal/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mid: id, ev }),
    });
  } catch {
    return empty(503); // not marked seen, so Kick's retry can succeed
  }
  if (res.status === 409) {
    seen.add(id, windowMs * 2);
    return empty(409);
  }
  if (!res.ok) return empty(503);
  seen.add(id, windowMs * 2);
  const out = await res.json().catch(() => ({}));
  return json(200, out);
}
