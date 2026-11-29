'use strict';
/* =====================================================================
 * KICK RELAY CLIENT: "Sign in with Kick" through the ChatQ relay.
 * Classic script (no modules, no dependencies). Defines window.KickRelay.
 * Inlined into index.html as <script id="kick-relay-client">.
 * Based on the reviewed kick-relay draft client; changes are marked "ChatQ:".
 *
 * Tokens live ONLY in this browser (localStorage by default). They are sent to
 * the relay in transit (exchange, refresh, /me, WebSocket auth, subscribe and
 * send) because only the relay holds the app's client_secret. The relay is
 * written never to store or log them.
 *
 * ChatQ: a session is bound to the relay origin that created it. A page
 * pointed at a different relay never sends an existing session's tokens there.
 * ===================================================================== */
(function (root) {
const KICK_CONFIG = Object.freeze({
  ID_BASE_DEFAULT: 'https://id.kick.com',
  API_BASE_DEFAULT: 'https://api.kick.com',
  PATHS: Object.freeze({
    authorize: '/oauth/authorize',
    users: '/public/v1/users',            // UNVERIFIED (see src/kick.js)
    channels: '/public/v1/channels',      // UNVERIFIED (see src/kick.js)
    subscriptions: '/public/v1/events/subscriptions',
    chat: '/public/v1/chat',
  }),
  SCOPES_DEFAULT: Object.freeze(['user:read', 'channel:read', 'events:subscribe']),
  SCOPE_SEND: 'chat:write',
  SCOPE_SEPARATOR: ' ',                   // UNVERIFIED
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
  CHAT_EVENT: Object.freeze({ name: 'chat.message.sent', version: 1 }),
  SUBSCRIBE_METHOD: 'webhook',
  CHAT_MAX_CHARS: 500,
  CHAT_TYPE_USER: 'user',
});
// ChatQ: the only authorize host accepted from a relay's /config (unless testing on loopback).
const PINNED_ID_BASE = 'https://id.kick.com';

const VERSION = '0.2.0-chatq';
const STORE_KEY = 'chatq_relay_session_v1';
const PKCE_KEY = 'chatq_relay_pkce_v1';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function b64url(bytes) {
  let s = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomB64url(nBytes) {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return b64url(b);
}

/** RFC 7636 S256: BASE64URL(SHA256(ASCII(code_verifier))). */
async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(digest);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function hasScope(scope, wanted) {
  if (Array.isArray(scope)) return scope.includes(wanted);
  return typeof scope === 'string' && scope.split(/[\s,]+/).includes(wanted);
}

// A Worker that is over its daily free-plan quota, or a relay that is overloaded,
// answers 5xx/429 (UNVERIFIED: the exact status Cloudflare returns once the free
// daily limit is exceeded). Surface that as a clear "relay_busy" code.
function busyOr(status, code, message) {
  if (status === 429 || status >= 500) return makeError('relay_busy', 'The relay is busy or over its daily limit. Try again later.', { status });
  return makeError(code, message, { status });
}

function makeError(code, message, extra) {
  const e = new Error(message || code);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

/** Storage that never throws: real Storage if usable, otherwise in-memory. */
function makeStore(preferred) {
  const mem = new Map();
  let backend = null;
  try {
    const s = preferred();
    if (s) {
      s.setItem('__kr_probe', '1');
      s.removeItem('__kr_probe');
      backend = s;
    }
  } catch {
    backend = null;
  }
  return {
    kind: backend ? 'storage' : 'memory',
    get(k) {
      try {
        if (backend) return backend.getItem(k);
      } catch {
        /* fall through */
      }
      return mem.has(k) ? mem.get(k) : null;
    },
    set(k, val) {
      try {
        if (backend) {
          backend.setItem(k, val);
          return;
        }
      } catch {
        /* fall through */
      }
      mem.set(k, val);
    },
    del(k) {
      try {
        if (backend) backend.removeItem(k);
      } catch {
        /* ignore */
      }
      mem.delete(k);
    },
  };
}

// ---------------------------------------------------------------------------
// Normalizer: compact wire event -> ChatQ chat event (exact shape, plus extras)
// ---------------------------------------------------------------------------

function normalizeChat(m, broadcasterId) {
  const msg = m && typeof m === 'object' ? m : {};
  const u = msg.u && typeof msg.u === 'object' ? msg.u : {};
  const b = msg.b && typeof msg.b === 'object' ? msg.b : {};
  const subN = Number(b.sub);
  const subMonths = Number.isFinite(subN) && subN > 0 ? Math.floor(subN) : 0;
  const uid = Number.isSafeInteger(u.id) ? u.id : null;
  const bidN = broadcasterId === null || broadcasterId === undefined ? null : Number(broadcasterId);
  return {
    platform: 'kick',
    user: typeof u.name === 'string' ? u.name : '',
    text: typeof msg.c === 'string' ? msg.c : '',
    id: typeof msg.id === 'string' ? msg.id : msg.id === undefined || msg.id === null ? '' : String(msg.id),
    ts: Number.isFinite(msg.ts) ? msg.ts : Date.now(),
    badges: {
      subscriber: subMonths > 0,
      subMonths,
      moderator: b.mod === true,
      broadcaster: (uid !== null && bidN !== null && uid === bidN) || b.bc === true,
    },
    userId: uid,
    emotes: Array.isArray(msg.e) ? msg.e : [],
    replyTo: typeof msg.r === 'string' ? msg.r : null,
  };
}

// ---------------------------------------------------------------------------
// The source
// ---------------------------------------------------------------------------

class KickRelaySource {
  constructor(opts = {}) {
    if (!opts.workerUrl || !/^https?:\/\/[^\s]+$/.test(opts.workerUrl)) throw makeError('bad_config', 'workerUrl (http/https) is required');
    this.workerUrl = String(opts.workerUrl).replace(/\/+$/, '');
    this.relayOrigin = new URL(this.workerUrl).origin;
    // ChatQ: a non-Kick authorize host from /config is accepted only on loopback test setups.
    this.allowTestHosts = !!opts.allowTestHosts;
    this.mode = ['auto', 'proxy', 'direct'].includes(opts.mode) ? opts.mode : 'auto';
    this.filterPrefix = typeof opts.filterPrefix === 'string' && opts.filterPrefix ? opts.filterPrefix : null;
    this._fetch = opts.fetch || ((...a) => globalThis.fetch(...a));
    this._WS = opts.WebSocket || globalThis.WebSocket;
    this._loc = opts.location || globalThis.location;
    this._navigate = opts.navigate || ((url) => globalThis.location.assign(url));
    this._history = opts.history || globalThis.history;
    this._t = {
      refreshSkewMs: opts.refreshSkewMs ?? 60000,
      heartbeatMs: opts.heartbeatMs ?? 25000,
      watchdogMs: opts.watchdogMs ?? 70000,
      backoffBaseMs: opts.backoffBaseMs ?? 1000,
      backoffCapMs: Math.min(opts.backoffCapMs ?? 30000, 30000),
    };
    const tokenStorage = opts.storageImpl
      ? () => opts.storageImpl
      : opts.storage === 'session'
        ? () => globalThis.sessionStorage
        : () => globalThis.localStorage;
    this._store = makeStore(tokenStorage);
    this._pkce = makeStore(opts.sessionStorageImpl ? () => opts.sessionStorageImpl : () => globalThis.sessionStorage);
    this._wantSend = !!opts.allowSend;
    this._listeners = { chat: new Set(), status: new Set(), error: new Set() };
    this._cfg = null;
    this._ws = null;
    this._attempts = 0;
    this._intentional = true;
    this._timers = { reconnect: null, heartbeat: null, refresh: null };
    this._refreshP = null;
    this.stats = { refreshes: 0, connects: 0, hellos: 0, reconnectDelays: [] };
    this.status = this._load() ? 'disconnected' : 'signedout';
    this._onPageHide = () => this._unsubscribeKeepalive();
  }

  // ----- events -----
  on(event, fn) {
    if (this._listeners[event] && typeof fn === 'function') this._listeners[event].add(fn);
    return this;
  }
  off(event, fn) {
    if (this._listeners[event]) this._listeners[event].delete(fn);
    return this;
  }
  _emit(event, payload) {
    for (const fn of [...(this._listeners[event] || [])]) {
      try {
        fn(payload);
      } catch {
        /* a listener error must not break the source */
      }
    }
  }
  _setStatus(status, detail) {
    this.status = status;
    const evt = { type: 'status', status };
    if (detail !== undefined) evt.detail = detail;
    this._emit('status', evt);
  }
  _error(code, message) {
    this._emit('error', { type: 'error', code, message: message || code });
  }

  // ----- storage -----
  _load() {
    try {
      const raw = this._store.get(STORE_KEY);
      if (!raw) return null;
      const r = JSON.parse(raw);
      // ChatQ: only a session created through THIS relay is usable here.
      return r && r.v === 1 && typeof r.access === 'string' && r.relay === this.relayOrigin ? r : null;
    } catch {
      return null;
    }
  }
  _save(rec) {
    // One write of the whole record: access and refresh tokens are replaced atomically.
    this._store.set(STORE_KEY, JSON.stringify(rec));
  }
  _clear() {
    // Only clear the session if it belongs to this relay.
    if (this._load()) this._store.del(STORE_KEY);
  }

  session() {
    const r = this._load();
    if (!r) return null;
    return { user: { id: r.bid, name: r.name, slug: r.slug }, scope: r.scope, allowSend: !!r.allowSend, expiresAt: r.expiresAt, relay: r.relay };
  }

  // ----- worker calls -----
  async _call(method, path, body, token, opts = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    let res;
    try {
      res = await this._fetch(this.workerUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), keepalive: !!opts.keepalive, cache: 'no-store', credentials: 'omit' });
    } catch {
      throw makeError('network', 'The relay could not be reached.');
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { res, json };
  }

  async config() {
    if (this._cfg) return this._cfg;
    const { res, json } = await this._call('GET', '/config');
    if (!res.ok || !json || !json.client_id || !json.redirect_uri) throw makeError('bad_config', 'The relay is not configured.');
    // ChatQ: the sign-in page must be Kick's own. A relay cannot send the streamer elsewhere.
    let idBase = '';
    try { idBase = new URL(String(json.id_base || PINNED_ID_BASE)).origin; } catch (e) { idBase = ''; }
    const loop = /^(127\.0\.0\.1|localhost|\[::1\])$/;
    let idHost = '';
    try { idHost = new URL(idBase).hostname; } catch (e) { idHost = ''; }
    if (idBase !== PINNED_ID_BASE && !(this.allowTestHosts && loop.test(idHost))) throw makeError('bad_config', 'The relay points sign-in at a host that is not id.kick.com.');
    json.id_base = idBase;
    json.send_enabled = json.send_enabled === true;
    this._cfg = json;
    return json;
  }

  async _authed(doCall) {
    let token = await this.getAccessToken();
    let r = await doCall(token);
    if (r.res && r.res.status === 401) {
      token = await this.refresh();
      r = await doCall(token);
    }
    return r;
  }

  async getAccessToken() {
    const rec = this._load();
    if (!rec) throw makeError('signedout', 'Not signed in.');
    if (rec.expiresAt - Date.now() <= this._t.refreshSkewMs) return this.refresh();
    return rec.access;
  }

  /** Single-flight refresh: concurrent callers share one promise. */
  refresh() {
    if (this._refreshP) return this._refreshP;
    this._refreshP = (async () => {
      const rec = this._load();
      if (!rec || !rec.refresh) {
        this._signedOutLocally('refresh_failed');
        throw makeError('refresh_failed', 'No refresh token.');
      }
      const { res, json } = await this._call('POST', '/auth/refresh', { refresh_token: rec.refresh });
      if (!res.ok || !json || !json.access_token) {
        if (res.status === 400 || res.status === 401) {
          this._signedOutLocally('refresh_failed');
          throw makeError('refresh_failed', 'Your Kick sign-in expired. Please sign in again.');
        }
        throw makeError(res.status === 429 ? 'rate_limited' : 'relay_busy', 'The relay could not refresh right now.');
      }
      this.stats.refreshes++;
      const next = {
        ...rec,
        access: json.access_token,
        // UNVERIFIED: Kick rotates refresh tokens; if a response ever lacks one we keep the old.
        refresh: json.refresh_token || rec.refresh,
        expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
        scope: json.scope || rec.scope,
      };
      this._save(next);
      this._scheduleRefresh();
      return next.access;
    })().finally(() => {
      this._refreshP = null;
    });
    return this._refreshP;
  }

  _signedOutLocally(code) {
    this._clear();
    this._error(code, 'Signed out: please sign in with Kick again.');
    this._stopSocket();
    this._intentional = true;
    this._setStatus('signedout');
  }

  _scheduleRefresh() {
    clearTimeout(this._timers.refresh);
    const rec = this._load();
    if (!rec || this._intentional) return;
    const due = Math.max(1000, rec.expiresAt - Date.now() - this._t.refreshSkewMs + 50);
    this._timers.refresh = setTimeout(() => {
      this.refresh().catch(() => {});
    }, due);
  }

  // ----- sign-in -----
  async signIn(opts = {}) {
    const cfg = await this.config();
    const withSend = opts.withSend ?? this._wantSend;
    const verifier = randomB64url(32); // 43 chars
    const state = randomB64url(16);
    const challenge = await pkceChallenge(verifier);
    this._pkce.set(PKCE_KEY, JSON.stringify({ v: verifier, s: state, at: Date.now(), send: !!withSend }));
    const scopes = [...(Array.isArray(cfg.scopes?.default) ? cfg.scopes.default : KICK_CONFIG.SCOPES_DEFAULT)];
    if (withSend) scopes.push(cfg.scopes?.send || KICK_CONFIG.SCOPE_SEND);
    const A = KICK_CONFIG.AUTHORIZE_PARAMS;
    const url = new URL(cfg.id_base + KICK_CONFIG.PATHS.authorize);
    url.searchParams.set(A.responseType, A.responseTypeValue);
    url.searchParams.set(A.clientId, cfg.client_id);
    url.searchParams.set(A.redirectUri, cfg.redirect_uri);
    url.searchParams.set(A.scope, scopes.join(KICK_CONFIG.SCOPE_SEPARATOR));
    url.searchParams.set(A.codeChallenge, challenge);
    url.searchParams.set(A.codeChallengeMethod, A.codeChallengeMethodValue);
    url.searchParams.set(A.state, state);
    this._setStatus('signingin');
    if (opts.redirect === false) return url.toString();
    // ChatQ: leaving for Kick's consent page is not "closing": keep the chat subscription
    // (the page comes straight back and would otherwise race its own unsubscribe).
    this._leavingForSignIn = true;
    this._navigate(url.toString());
    return url.toString();
  }

  async handleRedirect() {
    const q = new URLSearchParams((this._loc && this._loc.search) || '');
    const code = q.get('code');
    const state = q.get('state');
    const err = q.get('error');
    if (!code && !err) return this.session();
    let pk = null;
    try {
      pk = JSON.parse(this._pkce.get(PKCE_KEY) || 'null');
    } catch {
      pk = null;
    }
    this._pkce.del(PKCE_KEY); // verifier/state are for this one round trip only
    this._cleanUrl();
    if (err) {
      this._error('auth_failed', 'Sign-in was cancelled or refused at Kick.');
      this._setStatus(this._load() ? 'disconnected' : 'signedout');
      return null;
    }
    if (!pk || !safeEqual(pk.s, state || '')) {
      this._error('auth_failed', 'Sign-in failed a safety check (state mismatch). Please try again.');
      this._setStatus(this._load() ? 'disconnected' : 'signedout');
      return null;
    }
    const { res, json } = await this._call('POST', '/auth/exchange', { code, code_verifier: pk.v });
    if (!res.ok || !json || !json.access_token) {
      this._error(res.status === 429 ? 'rate_limited' : 'auth_failed', 'Kick did not accept the sign-in. Please try again.');
      this._setStatus(this._load() ? 'disconnected' : 'signedout');
      return null;
    }
    const rec = {
      v: 1,
      relay: this.relayOrigin,
      access: json.access_token,
      refresh: json.refresh_token || null,
      expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
      scope: json.scope || '',
      bid: null,
      name: null,
      slug: null,
      allowSend: false,
    };
    rec.allowSend = !!pk.send && hasScope(rec.scope, KICK_CONFIG.SCOPE_SEND);
    this._save(rec);
    try {
      await this._me();
    } catch {
      /* identity can be fetched again on connect */
    }
    this._wantSend = rec.allowSend;
    this._setStatus('disconnected');
    return this.session();
  }

  _cleanUrl() {
    try {
      if (this._history && this._loc && typeof this._history.replaceState === 'function') {
        this._history.replaceState(null, '', this._loc.pathname || '/');
      }
    } catch {
      /* ignore */
    }
  }

  async _me() {
    const { res, json } = await this._authed((t) => this._call('GET', '/me', undefined, t));
    if (!res.ok || !json || !Number.isSafeInteger(json.id)) throw makeError('auth_failed', 'Could not read your Kick account.');
    const rec = this._load();
    if (!rec) throw makeError('signedout', 'Not signed in.');
    rec.bid = json.id;
    rec.name = json.name || rec.name;
    rec.slug = json.slug || rec.slug;
    if (!rec.scope && Array.isArray(json.scopes)) rec.scope = json.scopes.join(' ');
    if (rec.allowSend && !hasScope(rec.scope, KICK_CONFIG.SCOPE_SEND)) rec.allowSend = false;
    this._save(rec);
    return rec;
  }

  async signOut() {
    const wasActive = !this._intentional;
    await this.disconnect().catch(() => {});
    const rec = this._load();
    if (rec) {
      // ChatQ (review fix L5): remove the chat subscription even when this page was
      // not connected, so a crashed tab's leftover subscription is cleaned up too.
      if (!wasActive) await this._unsubscribe({ closing: false }).catch(() => null);
      // Best effort revoke at Kick through the relay.
      for (const [token, hint] of [[rec.refresh, 'refresh_token'], [rec.access, 'access_token']]) {
        if (token) await this._call('POST', '/auth/revoke', { token, token_hint_type: hint }).catch(() => null);
      }
    }
    this._clear();
    this._pkce.del(PKCE_KEY);
    this._setStatus('signedout');
  }

  // ----- sending -----
  async setAllowSending(on, opts = {}) {
    const rec = this._load();
    if (!on) {
      this._wantSend = false;
      if (rec) {
        rec.allowSend = false;
        this._save(rec);
      }
      return { needsConsent: false };
    }
    if (rec && hasScope(rec.scope, KICK_CONFIG.SCOPE_SEND)) {
      rec.allowSend = true;
      this._wantSend = true;
      this._save(rec);
      return { needsConsent: false };
    }
    // Turning sending ON needs a new consent at Kick that includes chat:write.
    this._wantSend = true;
    const url = await this.signIn({ withSend: true, redirect: opts.redirect });
    return { needsConsent: true, url };
  }

  /** ChatQ: can this session send? {ok, reason}. All four gates must pass. */
  async canSend() {
    const rec = this._load();
    if (!rec) return { ok: false, reason: 'signedout' };
    if (!hasScope(rec.scope, KICK_CONFIG.SCOPE_SEND)) return { ok: false, reason: 'missing_scope' };
    let cfg;
    try { cfg = await this.config(); } catch (e) { return { ok: false, reason: 'relay_unreachable' }; }
    if (!cfg.send_enabled) return { ok: false, reason: 'relay_send_disabled' };
    if ((this.mode === 'direct') || (this.mode === 'auto' && cfg.subscribe_mode === 'direct')) return { ok: false, reason: 'direct_mode' };
    if (!rec.allowSend) return { ok: false, reason: 'not_allowed' };
    return { ok: true, reason: '' };
  }

  async _mode() {
    if (this.mode !== 'auto') return this.mode;
    const cfg = await this.config();
    return cfg.subscribe_mode === 'direct' ? 'direct' : 'proxy';
  }

  async _direct(method, pathKey, token, body, query) {
    const cfg = await this.config();
    const url = new URL((cfg.api_base || KICK_CONFIG.API_BASE_DEFAULT) + KICK_CONFIG.PATHS[pathKey]);
    if (query) for (const [k, val] of Object.entries(query)) url.searchParams.set(k, String(val));
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await this._fetch(url.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'omit' });
    } catch {
      throw makeError('cors_blocked', "Kick's API refused a direct call from this page (CORS or network). The relay author should set SUBSCRIBE_MODE=proxy.");
    }
    let json = null;
    try {
      json = res.status === 204 ? null : await res.json();
    } catch {
      json = null;
    }
    return { res, json };
  }

  async send(text, opts = {}) {
    const rec = this._load();
    if (!rec || !rec.allowSend || !hasScope(rec.scope, KICK_CONFIG.SCOPE_SEND)) {
      throw makeError('sending_disabled', 'Sending is turned off. Turn on "allow sending" and approve chat:write at Kick.');
    }
    if (typeof text !== 'string' || !text.trim()) throw makeError('invalid', 'Message is empty.');
    if ([...text].length > KICK_CONFIG.CHAT_MAX_CHARS) throw makeError('too_long', `Messages are limited to ${KICK_CONFIG.CHAT_MAX_CHARS} characters.`);
    const replyTo = opts.replyTo || undefined;
    const mode = await this._mode();
    let r;
    if (mode === 'proxy') {
      r = await this._authed((t) => this._call('POST', '/send', { content: text, reply_to_message_id: replyTo }, t));
    } else {
      if (!rec.bid) await this._me();
      const bid = this._load().bid;
      const body = { content: text, type: KICK_CONFIG.CHAT_TYPE_USER, broadcaster_user_id: bid };
      if (replyTo) body.reply_to_message_id = replyTo;
      try {
        r = await this._authed((t) => this._direct('POST', 'chat', t, body));
      } catch (e) {
        this._error(e.code || 'send_failed', e.message);
        throw e;
      }
    }
    if (r.res.status === 429) {
      const ra = Number(r.res.headers.get('retry-after') || (r.json && r.json.retry_after));
      const retryAfter = Number.isFinite(ra) ? ra : null;
      this._error('rate_limited', 'Kick is rate limiting messages. Try again shortly.');
      throw makeError('rate_limited', 'Rate limited by Kick.', { retryAfter });
    }
    if (r.res.status === 403 && r.json && r.json.error === 'missing_scope') throw makeError('sending_disabled', 'This sign-in does not include chat:write.');
    if (r.res.status === 403 && r.json && r.json.error === 'send_disabled') throw makeError('relay_send_disabled', 'The relay operator has sending turned off.');
    if (!r.res.ok) throw makeError('send_failed', 'Message was not sent.', { status: r.res.status });
    return { ok: true, messageId: (r.json && (r.json.message_id || r.json.data?.message_id)) || null };
  }

  // ----- subscribe -----
  async _subscribe() {
    const mode = await this._mode();
    if (mode === 'proxy') {
      const r = await this._authed((t) => this._call('POST', '/subscribe', {}, t));
      if (r.res.status === 409 && r.json && r.json.error === 'direct_mode') throw makeError('subscribe_failed', 'The relay is in direct mode; create the source with mode "auto" or "direct".');
      if (r.res.status === 429 && r.json && r.json.error === 'rate_limited') throw makeError('rate_limited', 'Too many subscribe attempts; waiting.');
      if (!r.res.ok) throw busyOr(r.res.status, 'subscribe_failed', 'Could not subscribe to your chat at Kick.');
      return r.json;
    }
    const rec = this._load();
    const bid = rec.bid;
    const list = await this._authed((t) => this._direct('GET', 'subscriptions', t));
    if (!list.res.ok) throw makeError('subscribe_failed', 'Could not list subscriptions at Kick.', { status: list.res.status });
    const rows = Array.isArray(list.json && list.json.data) ? list.json.data : [];
    const exists = rows.some((x) => (x.event || x.name) === KICK_CONFIG.CHAT_EVENT.name && Number(x.broadcaster_user_id) === bid);
    if (exists) return { ok: true, already: true };
    const body = { events: [{ name: KICK_CONFIG.CHAT_EVENT.name, version: KICK_CONFIG.CHAT_EVENT.version }], method: KICK_CONFIG.SUBSCRIBE_METHOD, broadcaster_user_id: bid };
    const r = await this._authed((t) => this._direct('POST', 'subscriptions', t, body));
    if (!r.res.ok && r.res.status !== 409) throw makeError('subscribe_failed', 'Could not subscribe to your chat at Kick.', { status: r.res.status });
    return { ok: true };
  }

  async _unsubscribe(opts = {}) {
    const mode = await this._mode();
    if (mode === 'proxy') {
      // ChatQ: {closing:true} tells the relay that this page's own socket is going away.
      await this._authed((t) => this._call('POST', '/unsubscribe', { closing: opts.closing !== false }, t));
      return;
    }
    const rec = this._load();
    const list = await this._authed((t) => this._direct('GET', 'subscriptions', t));
    const rows = Array.isArray(list.json && list.json.data) ? list.json.data : [];
    for (const x of rows) {
      if ((x.event || x.name) === KICK_CONFIG.CHAT_EVENT.name && Number(x.broadcaster_user_id) === rec.bid) {
        await this._authed((t) => this._direct('DELETE', 'subscriptions', t, undefined, { id: x.id }));
      }
    }
  }

  _unsubscribeKeepalive() {
    // Best effort on page close so idle streamers cost nothing (proxy mode only).
    const rec = this._load();
    if (this._leavingForSignIn) return;
    if (!rec || this._intentional || (this.mode === 'direct') || (this._cfg && this._cfg.subscribe_mode === 'direct' && this.mode === 'auto')) return;
    try {
      this._fetch(`${this.workerUrl}/unsubscribe`, { method: 'POST', keepalive: true, cache: 'no-store', credentials: 'omit', headers: { authorization: `Bearer ${rec.access}`, 'content-type': 'application/json' }, body: '{"closing":true}' });
    } catch {
      /* ignore */
    }
  }

  // ----- connect / socket -----
  async connect(channel) {
    const rec0 = this._load();
    if (!rec0) {
      this._setStatus('signedout');
      throw makeError('signedout', 'Sign in with Kick first.');
    }
    this._intentional = false;
    this._attempts = 0;
    this._setStatus('connecting');
    try {
      let rec = rec0;
      if (!rec.bid || !rec.slug) rec = await this._me();
      if (channel && rec.slug && String(channel).toLowerCase() !== String(rec.slug).toLowerCase()) {
        throw makeError('channel_mismatch', `You are signed in as ${rec.slug}; this tool only reads your own channel.`);
      }
      await this._subscribe();
    } catch (e) {
      if (this.status === 'signedout') throw e;
      this._intentional = true;
      this._error(e.code || 'subscribe_failed', e.message);
      this._setStatus('error', e.code);
      throw e;
    }
    this._setStatus('subscribed');
    if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('pagehide', this._onPageHide);
    this._scheduleRefresh();
    return new Promise((resolve, reject) => {
      this._firstConnect = { resolve, reject };
      this._openSocket();
    });
  }

  async _openSocket() {
    if (this._intentional) return;
    let token;
    let rec;
    try {
      token = await this.getAccessToken();
      rec = this._load();
    } catch (e) {
      if (this.status === 'signedout') return this._failFirst(e);
      return this._scheduleReconnect('refresh_unavailable');
    }
    if (this._intentional) return;
    const url = `${this.workerUrl.replace(/^http/, 'ws')}/ws?bid=${encodeURIComponent(rec.bid)}`;
    let ws;
    try {
      ws = new this._WS(url);
    } catch {
      return this._scheduleReconnect('socket_failed');
    }
    this._ws = ws;
    this.stats.connects++;
    this._lastMsg = Date.now();
    const bid = rec.bid;
    ws.onopen = () => {
      // The token is presented ONCE, as the first message (never in the URL).
      const msg = { type: 'auth', token };
      if (this.filterPrefix) msg.filterPrefix = this.filterPrefix;
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        /* close handler reconnects */
      }
      token = null;
    };
    ws.onmessage = (e) => {
      this._lastMsg = Date.now();
      let m;
      try {
        m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'hello') {
        this._attempts = 0;
        this.stats.hellos++;
        this._startHeartbeat(ws);
        this._setStatus('connected');
        if (this._firstConnect) {
          this._firstConnect.resolve(this.session());
          this._firstConnect = null;
        }
      } else if (m.t === 'chat') {
        this._emit('chat', normalizeChat(m, bid));
      } else if (m.t === 'err') {
        const code = typeof m.code === 'string' ? m.code : 'error';
        if (code === 'auth_failed') this._needRefresh = true;
        if ((code === 'token_expired' || code === 'evicted') && this._ws === ws) {
          // ChatQ (review fix M4 / M2): the relay is closing this socket. Do not wait for the close
          // frame (it can arrive late): drop it and reconnect now, with a fresh token after expiry.
          this._stopSocket();
          if (code === 'token_expired') { this._needRefresh = true; this._attempts = 0; this._scheduleReconnect('token_expired', 50); }
          else this._scheduleReconnect('evicted');
        }
        const msgs = { overflow: 'Chat is arriving faster than the relay forwards it; some messages were skipped.', too_many_sockets: 'Too many open tabs for this channel.', token_expired: 'Sign-in token expired; reconnecting with a fresh one.', evicted: 'The relay closed a waiting connection; reconnecting.' };
        this._error(code, msgs[code] || code);
      }
    };
    ws.onerror = () => {};
    ws.onclose = (e) => this._socketGone(ws, e && e.code);
  }

  _failFirst(e) {
    if (this._firstConnect) {
      this._firstConnect.reject(e);
      this._firstConnect = null;
    }
  }

  _socketGone(ws, code) {
    if (this._ws !== ws) return;
    this._ws = null;
    clearInterval(this._timers.heartbeat);
    if (this._intentional) return;
    if (code === 4403 || code === 4429) {
      this._intentional = true;
      this._setStatus('error', code === 4429 ? 'too_many_sockets' : 'bid_mismatch');
      return this._failFirst(makeError(code === 4429 ? 'too_many_sockets' : 'auth_failed', 'The relay refused this connection.'));
    }
    if (code === 4401) this._needRefresh = true;
    if (code === 4440) {
      // ChatQ (review fix M4): the relay closed the socket at token expiry.
      // Refresh and reconnect at once with a fresh token.
      this._needRefresh = true;
      this._attempts = 0;
      return this._scheduleReconnect('token_expired', 50);
    }
    this._scheduleReconnect(code);
  }

  _scheduleReconnect(reason, fixedDelay) {
    if (this._intentional) return;
    clearTimeout(this._timers.reconnect);
    const ceiling = Math.min(this._t.backoffCapMs, this._t.backoffBaseMs * 2 ** this._attempts);
    const delay = fixedDelay != null ? fixedDelay : Math.round(ceiling / 2 + Math.random() * (ceiling / 2)); // exponential, "equal jitter", cap 30 s
    this._attempts = Math.min(this._attempts + 1, 30);
    this.stats.reconnectDelays.push(delay);
    this._setStatus('reconnecting', { attempt: this._attempts, delayMs: delay, reason: typeof reason === 'number' ? `close_${reason}` : reason });
    this._timers.reconnect = setTimeout(async () => {
      if (this._intentional) return;
      try {
        if (this._needRefresh) {
          this._needRefresh = false;
          await this.refresh();
        }
        await this._subscribe(); // idempotent; re-subscribes if Kick dropped it
      } catch (e) {
        if (this.status === 'signedout') return this._failFirst(e);
        return this._scheduleReconnect(e.code || 'subscribe_failed');
      }
      this._openSocket();
    }, delay);
  }

  _startHeartbeat(ws) {
    clearInterval(this._timers.heartbeat);
    this._timers.heartbeat = setInterval(() => {
      if (this._ws !== ws) return clearInterval(this._timers.heartbeat);
      if (Date.now() - this._lastMsg > this._t.watchdogMs) {
        // Watchdog: no pong or chat for too long; drop and reconnect.
        this._stopSocket();
        this._scheduleReconnect('watchdog');
        return;
      }
      try {
        ws.send('{"t":"ping"}');
      } catch {
        /* close handler reconnects */
      }
    }, this._t.heartbeatMs);
  }

  _stopSocket() {
    clearInterval(this._timers.heartbeat);
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close(1000, 'bye');
      } catch {
        /* ignore */
      }
    }
  }

  async disconnect() {
    const wasActive = !this._intentional;
    this._intentional = true;
    clearTimeout(this._timers.reconnect);
    clearTimeout(this._timers.refresh);
    this._stopSocket();
    if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('pagehide', this._onPageHide);
    this._failFirst(makeError('disconnected', 'Disconnected.'));
    if (wasActive && this._load()) {
      try {
        await this._unsubscribe({ closing: true });
      } catch {
        /* best effort */
      }
    }
    if (this._load()) this._setStatus('disconnected');
  }
}

root.KickRelay = Object.freeze({
  version: VERSION,
  KICK_CONFIG,
  create: (opts) => new KickRelaySource(opts),
  pkceChallenge,
  normalizeChat,
  STORE_KEY,
});
})(typeof window !== 'undefined' ? window : globalThis);
