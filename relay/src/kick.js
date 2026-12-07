// src/kick.js
// ---------------------------------------------------------------------------
// EVERY Kick-specific detail used by the Worker lives in this one file:
// hostnames, paths, header names, body field names, scope strings, the
// signature string format, payload field names and error shapes.
// If Kick changes something (or a guess below is wrong) this is a one-file fix.
//
// Marking convention:
//   OFFICIAL     - taken from Kick's public docs (researched 2026-11-28, per brief)
//   UNVERIFIED:  - a best guess that has NOT been checked against live Kick.
//                  Every one of these is listed in README.md / the final note
//                  and must be checked using TEST-CHECKLIST.md.
//
// The browser client has a mirror of the public subset of this file
// (KICK_CONFIG in client/kick-relay-client.js) and the mock Kick server has
// its own copy (MOCK_KICK_SPEC in mock/mock-kick.js). test/11-lint-config
// asserts the three copies agree.
// ---------------------------------------------------------------------------

export const KICK = Object.freeze({
  // OFFICIAL hosts. Overridable via KICK_ID_BASE / KICK_API_BASE vars (tests -> mock).
  ID_BASE_DEFAULT: 'https://id.kick.com',
  API_BASE_DEFAULT: 'https://api.kick.com',

  PATHS: Object.freeze({
    authorize: '/oauth/authorize',              // OFFICIAL
    token: '/oauth/token',                      // OFFICIAL
    revoke: '/oauth/revoke',                    // OFFICIAL
    introspect: '/oauth/token/introspect',      // OFFICIAL
    // UNVERIFIED: users endpoint path; returns the user the token belongs to.
    users: '/public/v1/users',
    // UNVERIFIED: channels endpoint path; returns the token owner's channel (slug).
    channels: '/public/v1/channels',
    subscriptions: '/public/v1/events/subscriptions', // OFFICIAL
    publicKey: '/public/v1/public-key',         // OFFICIAL
    chat: '/public/v1/chat',                    // OFFICIAL
  }),

  // OFFICIAL scope list.
  SCOPES_ALL: Object.freeze([
    'user:read', 'channel:read', 'channel:write', 'channel:rewards:read',
    'channel:rewards:write', 'chat:write', 'streamkey:read', 'events:subscribe',
    'moderation:ban', 'moderation:chat_message:manage', 'kicks:read', 'ads:read', 'ads:write',
  ]),
  SCOPES_DEFAULT: Object.freeze(['user:read', 'channel:read', 'events:subscribe']),
  SCOPE_SEND: 'chat:write',
  // UNVERIFIED: scopes are space-separated in the authorize URL and in `scope` responses.
  SCOPE_SEPARATOR: ' ',

  // OFFICIAL (standard OAuth 2.0 + PKCE parameter names).
  AUTHORIZE_PARAMS: Object.freeze({
    responseType: 'response_type',
    responseTypeValue: 'code',
    clientId: 'client_id',
    redirectUri: 'redirect_uri',
    scope: 'scope',
    state: 'state',
    codeChallenge: 'code_challenge',
    codeChallengeMethod: 'code_challenge_method',
    codeChallengeMethodValue: 'S256',
  }),

  // OFFICIAL header names (lower-cased; HTTP headers are case-insensitive).
  WEBHOOK_HEADERS: Object.freeze({
    id: 'kick-event-message-id',
    timestamp: 'kick-event-message-timestamp',
    signature: 'kick-event-signature',
    type: 'kick-event-type',        // not required for verification
    version: 'kick-event-version',  // not required for verification
  }),

  CHAT_EVENT: Object.freeze({ name: 'chat.message.sent', version: 1 }), // OFFICIAL
  SUBSCRIBE_METHOD: 'webhook',                                         // OFFICIAL
  CHAT_MAX_CHARS: 500,                                                 // OFFICIAL
  CHAT_TYPE_USER: 'user',                                              // OFFICIAL

  // OFFICIAL (typical) token response fields. Only these are passed to the browser.
  TOKEN_RESPONSE_FIELDS: Object.freeze(['access_token', 'token_type', 'refresh_token', 'expires_in', 'scope']),

  // The exact Kick hosts every outbound call is pinned to (review fix L1).
  PINNED_HOSTS: Object.freeze(['id.kick.com', 'api.kick.com']),

  // UNVERIFIED: whether Kick sends `Content-Type: application/json` on webhooks.
  // Kept false so a different content type does not silently drop all chat.
  WEBHOOK_REQUIRE_JSON_CONTENT_TYPE: false,
});

// ---------------------------------------------------------------------------
// Base URL handling. Only fixed paths from KICK.PATHS are ever appended:
// no client-supplied URL or path is ever forwarded (no open proxy).
// ---------------------------------------------------------------------------

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Returns a validated origin string for the id or api base, or throws.
 *
 * PINNED (review fix L1): in normal operation the ONLY accepted bases are the
 * real Kick hosts, so a mis-set KICK_ID_BASE / KICK_API_BASE can never send the
 * client_secret (or a streamer's token) anywhere else. A different base is
 * accepted only when KICK_TEST_HOSTS === "1" AND it is a loopback http(s) URL
 * (the local mock). Anything else throws 'bad_kick_base' and the request fails
 * closed with 500 not_configured.
 */
export function kickBase(env, which) {
  const dflt = which === 'id' ? KICK.ID_BASE_DEFAULT : KICK.API_BASE_DEFAULT;
  const raw = which === 'id' ? env.KICK_ID_BASE : env.KICK_API_BASE;
  if (raw === undefined || raw === null || raw === '') return dflt;
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new Error('bad_kick_base');
  }
  if (u.username || u.password) throw new Error('bad_kick_base');
  if (u.origin === dflt) return dflt;
  const testHosts = String(env.KICK_TEST_HOSTS || '') === '1';
  if (testHosts && (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname)) return u.origin;
  throw new Error('bad_kick_base');
}

export function kickUrl(env, which, pathKey, query) {
  const path = KICK.PATHS[pathKey];
  if (!path) throw new Error('bad_kick_path');
  const u = new URL(kickBase(env, which) + path);
  if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  return u.toString();
}

const FETCH_TIMEOUT_MS = 8000;

async function kickFetch(url, init) {
  // Never logs. Callers sanitize failures.
  return fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

async function readJsonSafe(res) {
  try {
    const t = await res.text();
    if (t.length > 65536) return null;
    return t ? JSON.parse(t) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// OAuth bodies
// ---------------------------------------------------------------------------

/** OFFICIAL (typical shape): form-encoded authorization_code grant with PKCE. */
export function tokenExchangeForm({ code, codeVerifier, clientId, clientSecret, redirectUri }) {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
    code_verifier: codeVerifier,
  });
}

/** OFFICIAL (typical shape): refresh grant. */
export function tokenRefreshForm({ refreshToken, clientId, clientSecret }) {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });
}

// UNVERIFIED: revoke parameter names `token` and `token_hint_type`
// (values `access_token` | `refresh_token`), sent form-encoded with client credentials.
export function tokenRevokeForm({ token, hint, clientId, clientSecret }) {
  const p = new URLSearchParams({ token, client_id: clientId, client_secret: clientSecret });
  if (hint === 'access_token' || hint === 'refresh_token') p.set('token_hint_type', hint);
  return p;
}

export async function postTokenEndpoint(env, pathKey, form) {
  return kickFetch(kickUrl(env, 'id', pathKey), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
}

/** Whitelist the token response fields passed back to the browser. */
export function pickTokenResponse(json) {
  if (!json || typeof json !== 'object') return null;
  const out = {};
  if (typeof json.access_token !== 'string' || !json.access_token) return null;
  out.access_token = json.access_token;
  out.token_type = typeof json.token_type === 'string' ? json.token_type : 'Bearer';
  if (typeof json.refresh_token === 'string') out.refresh_token = json.refresh_token;
  const exp = Number(json.expires_in);
  out.expires_in = Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : 3600; // UNVERIFIED fallback if missing
  if (typeof json.scope === 'string') out.scope = json.scope;
  return out;
}

/**
 * Sanitized error code from a Kick error body. UNVERIFIED: Kick's OAuth errors
 * follow RFC 6749 (`{"error":"invalid_grant", ...}`); API errors may use `message`.
 * Only a short [a-z_] code is ever returned, so no token or body is echoed.
 */
export function kickErrorCode(json) {
  const c = json && typeof json === 'object' ? json.error : null;
  if (typeof c === 'string' && /^[a-z_]{1,40}$/.test(c)) return c;
  return 'kick_error';
}

// ---------------------------------------------------------------------------
// Webhook signature (OFFICIAL format: `id.timestamp.rawbody`, RSA PKCS#1 v1.5 SHA-256, base64)
// ---------------------------------------------------------------------------

/** OFFICIAL: the signed string, literal dots, raw body as text. */
export function signedString(messageId, timestamp, rawBody) {
  return `${messageId}.${timestamp}.${rawBody}`;
}

/**
 * UNVERIFIED: Kick's timestamp format. Accepts RFC3339 (e.g. 2026-11-28T12:00:00Z,
 * with optional fraction / offset) or epoch seconds / milliseconds (digits only;
 * < 1e12 is treated as seconds). Returns epoch ms or NaN.
 */
export function parseKickTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const v = value.trim();
  if (v.length === 0 || v.length > 64) return NaN;
  if (/^\d{1,16}$/.test(v)) {
    const n = Number(v);
    return n < 1e12 ? n * 1000 : n;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/i.test(v)) return NaN;
  return Date.parse(v);
}

// UNVERIFIED: message id charset/length (Kick ids look like ULIDs, but this is a guess).
export function isPlausibleMessageId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_:.\-]{1,128}$/.test(id);
}

export function isPlausibleSignature(sig) {
  return typeof sig === 'string' && sig.length >= 16 && sig.length <= 2048 && /^[A-Za-z0-9+/=_\-]+$/.test(sig);
}

/**
 * OFFICIAL: GET /public/v1/public-key returns the PEM; it MAY be wrapped in a
 * JSON envelope. UNVERIFIED envelope shape: {"data":{"public_key":"-----BEGIN..."}};
 * we also accept {"public_key":...} and {"data":"-----BEGIN..."}.
 */
export function extractPem(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t.startsWith('-----BEGIN')) return t;
  try {
    const j = JSON.parse(t);
    const cand = [j?.data?.public_key, j?.public_key, j?.data, j?.key];
    for (const c of cand) if (typeof c === 'string' && c.trim().startsWith('-----BEGIN')) return c.trim();
  } catch {
    /* not JSON */
  }
  return null;
}

function b64ToBytes(b64) {
  const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function importKickPublicKey(pem) {
  const body = pem.replace(/-----BEGIN [^-]+-----/, '').replace(/-----END [^-]+-----/, '').replace(/\s+/g, '');
  return crypto.subtle.importKey('spki', b64ToBytes(body), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}

export async function fetchKickPublicKey(env) {
  const res = await kickFetch(kickUrl(env, 'api', 'publicKey'), { method: 'GET', headers: { accept: 'application/json, application/x-pem-file, text/plain' } });
  if (!res.ok) throw new Error('public_key_fetch_failed');
  const pem = extractPem(await res.text());
  if (!pem) throw new Error('public_key_parse_failed');
  return importKickPublicKey(pem);
}

const textEncoder = new TextEncoder();

export async function verifyKickSignature(key, messageId, timestamp, rawBody, signatureB64) {
  let sig;
  try {
    sig = b64ToBytes(signatureB64);
  } catch {
    return false;
  }
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, textEncoder.encode(signedString(messageId, timestamp, rawBody)));
}

// ---------------------------------------------------------------------------
// Identity: who does this access token belong to, and what scopes does it have?
// ---------------------------------------------------------------------------

const authHeader = (token) => ({ authorization: `Bearer ${token}`, accept: 'application/json' });

/**
 * identify(token) -> { broadcasterId, scopes, expiresIn, name }
 *   - broadcasterId from the users endpoint.
 *     UNVERIFIED: GET /public/v1/users (no query) returns {"data":[{"user_id":123,"name":"..."}]}
 *     for the token owner.
 *   - scopes / expiry from introspect.
 *     UNVERIFIED: POST /oauth/token/introspect with the Bearer token returns
 *     {"data":{"active":true,"scope":"user:read ...","exp":<epoch s>,"client_id":"..."}}.
 *     If introspect fails, scopes is null (unknown) and anything that needs a
 *     scope (sending) is refused.
 * Throws Error('unauthorized') on 401 from Kick, Error('kick_unavailable') otherwise.
 * The token is NOT kept anywhere after this returns.
 */
export async function identify(token, env, { wantScopes = true } = {}) {
  const usersP = kickFetch(kickUrl(env, 'api', 'users'), { method: 'GET', headers: authHeader(token) });
  const introP = wantScopes
    ? kickFetch(kickUrl(env, 'id', 'introspect'), { method: 'POST', headers: authHeader(token) }).catch(() => null)
    : Promise.resolve(null);
  let usersRes;
  try {
    usersRes = await usersP;
  } catch {
    throw new Error('kick_unavailable');
  }
  if (usersRes.status === 401 || usersRes.status === 403) throw new Error('unauthorized');
  if (!usersRes.ok) throw new Error('kick_unavailable');
  const uj = await readJsonSafe(usersRes);
  const user = Array.isArray(uj?.data) ? uj.data[0] : uj?.data;
  const bid = Number(user?.user_id);
  if (!Number.isSafeInteger(bid) || bid <= 0) throw new Error('kick_unavailable');

  let scopes = null;
  let expiresIn = null;
  const introRes = await introP;
  if (introRes && introRes.ok) {
    const ij = await readJsonSafe(introRes);
    const d = ij?.data ?? ij;
    if (d && d.active === false) throw new Error('unauthorized');
    if (typeof d?.scope === 'string') scopes = d.scope.split(/[\s,]+/).filter(Boolean);
    const exp = Number(d?.exp);
    if (Number.isFinite(exp)) expiresIn = Math.max(0, Math.floor(exp - Date.now() / 1000));
  } else if (introRes) {
    await introRes.body?.cancel();
  }
  const name = typeof user?.name === 'string' ? user.name.slice(0, 64) : null;
  // UNVERIFIED: that the users endpoint with no query returns the TOKEN OWNER
  // (not an arbitrary user) and that introspect returns the real granted scopes.
  // Both are on the first-live-run checklist.
  return { broadcasterId: bid, scopes, expiresIn, name };
}

/** UNVERIFIED: GET /public/v1/channels (no query) returns {"data":[{"broadcaster_user_id":123,"slug":"..."}]}. */
export async function channelSlug(token, env) {
  try {
    const res = await kickFetch(kickUrl(env, 'api', 'channels'), { method: 'GET', headers: authHeader(token) });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const j = await readJsonSafe(res);
    const ch = Array.isArray(j?.data) ? j.data[0] : j?.data;
    return typeof ch?.slug === 'string' && /^[A-Za-z0-9_\-]{1,64}$/.test(ch.slug) ? ch.slug : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Event subscriptions
// ---------------------------------------------------------------------------

/** OFFICIAL (best-known) subscribe body. */
export function subscribeBody(broadcasterId) {
  return {
    events: [{ name: KICK.CHAT_EVENT.name, version: KICK.CHAT_EVENT.version }],
    method: KICK.SUBSCRIBE_METHOD,
    broadcaster_user_id: broadcasterId,
  };
}

/**
 * UNVERIFIED: GET /public/v1/events/subscriptions returns
 * {"data":[{"id":"...","event":"chat.message.sent","version":1,"broadcaster_user_id":123,"method":"webhook"}]}
 * Returns the ids of existing chat.message.sent subscriptions for this broadcaster.
 */
export async function listChatSubscriptionIds(token, broadcasterId, env) {
  const res = await kickFetch(kickUrl(env, 'api', 'subscriptions'), { method: 'GET', headers: authHeader(token) });
  if (res.status === 401) throw new Error('unauthorized');
  if (!res.ok) throw new Error('kick_unavailable');
  const j = await readJsonSafe(res);
  const rows = Array.isArray(j?.data) ? j.data : [];
  return rows
    .filter((r) => (r?.event ?? r?.name) === KICK.CHAT_EVENT.name && Number(r?.broadcaster_user_id) === broadcasterId)
    .map((r) => String(r.id ?? r.subscription_id ?? ''))
    .filter((id) => /^[A-Za-z0-9_\-]{1,128}$/.test(id));
}

/**
 * Create the chat.message.sent subscription. Treats "already exists" as success.
 * UNVERIFIED: duplicate responses are 409, or 200 with data[i].error mentioning "exist".
 * Returns { created: boolean } or throws.
 */
export async function createChatSubscription(token, broadcasterId, env) {
  const res = await kickFetch(kickUrl(env, 'api', 'subscriptions'), {
    method: 'POST',
    headers: { ...authHeader(token), 'content-type': 'application/json' },
    body: JSON.stringify(subscribeBody(broadcasterId)),
  });
  if (res.status === 401) throw new Error('unauthorized');
  if (res.status === 403) throw new Error('forbidden');
  if (res.status === 429) throw new Error('rate_limited');
  const j = await readJsonSafe(res);
  if (res.status === 409) return { created: false };
  if (!res.ok) throw new Error('kick_unavailable');
  const rows = Array.isArray(j?.data) ? j.data : [];
  const err = rows.find((r) => r && r.error);
  if (err) {
    if (/exist/i.test(String(err.error))) return { created: false };
    throw new Error('kick_unavailable');
  }
  return { created: true };
}

/** UNVERIFIED (flagged best-known): DELETE /public/v1/events/subscriptions?id=<subscription id>. */
export async function deleteSubscription(token, subscriptionId, env) {
  const res = await kickFetch(kickUrl(env, 'api', 'subscriptions', { id: subscriptionId }), { method: 'DELETE', headers: authHeader(token) });
  await res.body?.cancel();
  if (res.status === 401) throw new Error('unauthorized');
  return res.ok || res.status === 404;
}

// ---------------------------------------------------------------------------
// Sending chat (OFFICIAL body fields)
// ---------------------------------------------------------------------------

export function chatBody({ broadcasterId, content, replyTo }) {
  const b = { content, type: KICK.CHAT_TYPE_USER, broadcaster_user_id: broadcasterId };
  if (replyTo) b.reply_to_message_id = replyTo;
  return b;
}

export async function sendChat(token, args, env) {
  return kickFetch(kickUrl(env, 'api', 'chat'), {
    method: 'POST',
    headers: { ...authHeader(token), 'content-type': 'application/json' },
    body: JSON.stringify(chatBody(args)),
  });
}

/** UNVERIFIED: success body {"data":{"is_sent":true,"message_id":"..."}}. */
export function sentMessageId(json) {
  const id = json?.data?.message_id ?? json?.message_id;
  return isPlausibleMessageId(id) ? id : null;
}

/** Retry-After pass-through (seconds or HTTP date), sanitized to an integer of seconds. */
export function retryAfterSeconds(headerValue) {
  if (!headerValue) return null;
  const v = String(headerValue).trim();
  if (/^\d{1,6}$/.test(v)) return Number(v);
  const d = Date.parse(v);
  if (Number.isFinite(d)) return Math.max(0, Math.ceil((d - Date.now()) / 1000));
  return null;
}

// ---------------------------------------------------------------------------
// chat.message.sent v1 payload -> compact wire event sent to sockets.
// OFFICIAL fields: message_id, replies_to, broadcaster, sender, content, emotes, created_at.
// sender: user_id, username, is_verified, channel_slug, identity.badges[] ({text,type,count?}).
// Wire shape: {"t":"chat","id","ts","u":{"id","name","slug","verified"},"c","b":{"sub","mod","gift","bc"},"e":[...],"r"}
// ---------------------------------------------------------------------------

export function broadcasterIdOf(payload) {
  const id = Number(payload?.broadcaster?.user_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function toCompactEvent(payload, receivedAt = Date.now()) {
  if (!payload || typeof payload !== 'object') return null;
  const bid = broadcasterIdOf(payload);
  if (bid === null) return null;
  const s = payload.sender && typeof payload.sender === 'object' ? payload.sender : {};
  const badges = Array.isArray(s.identity?.badges) ? s.identity.badges : [];
  let sub = 0;
  let mod = false;
  let gift = false;
  let bc = false;
  for (const b of badges) {
    const type = typeof b?.type === 'string' ? b.type : '';
    if (type === 'subscriber') {
      const n = Number(b.count);
      sub = Math.max(sub, Number.isFinite(n) && n > 0 ? Math.floor(n) : 1);
    } else if (type === 'moderator') mod = true;
    else if (type === 'sub_gifter') gift = true;
    else if (type === 'broadcaster') bc = true; // UNVERIFIED: a `broadcaster` badge type may exist
  }
  // Documented default: if created_at is missing or unparseable, use receive time.
  const parsed = typeof payload.created_at === 'string' ? Date.parse(payload.created_at) : NaN;
  const ts = Number.isFinite(parsed) ? parsed : receivedAt;
  const uid = Number(s.user_id);
  const replyTo = payload.replies_to && typeof payload.replies_to === 'object' ? payload.replies_to.message_id ?? null : null;
  return {
    t: 'chat',
    id: typeof payload.message_id === 'string' ? payload.message_id : String(payload.message_id ?? ''),
    ts,
    bid,
    u: {
      id: Number.isSafeInteger(uid) ? uid : null,
      name: typeof s.username === 'string' ? s.username : '',
      slug: typeof s.channel_slug === 'string' ? s.channel_slug : '',
      verified: s.is_verified === true,
    },
    c: typeof payload.content === 'string' ? payload.content : '',
    b: { sub, mod, gift, bc },
    e: Array.isArray(payload.emotes) ? payload.emotes : [],
    r: typeof replyTo === 'string' ? replyTo : null,
  };
}
