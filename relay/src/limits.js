// src/limits.js
// Rate limits, size caps, origin checks, security headers, constant-time compare.
// Nothing here is Kick-specific. Nothing here logs.

export function intVar(env, name, dflt) {
  const v = env[name];
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

export const DEFAULTS = Object.freeze({
  MAX_AUTH_BODY_BYTES: 4096,
  MAX_WEBHOOK_BODY_BYTES: 65536,
  RL_AUTH_PER_MIN: 20,        // per IP, auth routes (exchange/refresh/revoke)
  RL_API_PER_MIN: 60,         // per IP, bearer routes (/me, /subscribe, /unsubscribe, /send) (review fix M1)
  RL_WS_PER_MIN: 30,          // per IP, /ws connects
  RL_SUBSCRIBE_PER_MIN: 10,   // per broadcaster
  RL_SEND_PER_MIN: 30,        // per broadcaster (ChatQ's own client limit is 1 per 2 s, burst 5)
  RL_WEBHOOK_BAD_PER_MIN: 30, // per IP: webhook requests that FAIL a check; over it, rejected before any work (M3)
  FANOUT_MAX_PER_SEC: 20,     // per broadcaster, enforced in the Hub DO
  MAX_SOCKETS_PER_BROADCASTER: 5,
  MAX_PENDING_SOCKETS: 10,    // unauthenticated sockets per Hub (oldest is evicted when full: M2)
  MAX_PENDING_PER_IP: 2,      // unauthenticated sockets per Hub from one IP (M2)
  BOUND_MAX_SECONDS: 3600,    // a bound socket is closed at token expiry, and never lives longer than this (M4)
  AUTH_DEADLINE_MS: 5000,
  REPLAY_WINDOW_SECONDS: 300,
  PUBLIC_KEY_TTL_SECONDS: 3600,
  PUBLIC_KEY_REFETCH_MIN_SECONDS: 60,
});

export const v = (env, name) => intVar(env, name, DEFAULTS[name]);

/** Server-side send switch (review fix L2). OFF unless SEND_ENABLED is exactly "1" or "true". */
export function sendEnabled(env) {
  const s = String(env.SEND_ENABLED ?? '').trim().toLowerCase();
  return s === '1' || s === 'true';
}

/** Short, non-reversible tag for an IP (only kept in memory, never stored). */
export async function ipTag(ip) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`chatq-relay-ip:${ip}`));
  return btoa(String.fromCharCode(...new Uint8Array(d).slice(0, 9)));
}

// ---------------------------------------------------------------------------
// Origins and headers
// ---------------------------------------------------------------------------

let originCacheKey = null;
let originCache = new Set();

export function allowedOrigins(env) {
  const raw = String(env.ALLOWED_ORIGINS || '');
  if (raw !== originCacheKey) {
    originCacheKey = raw;
    // Exact match only. No wildcards: a "*" entry is ignored on purpose.
    originCache = new Set(raw.split(',').map((s) => s.trim()).filter((s) => s && s !== '*' && /^https?:\/\/[^/\s]+$/.test(s)));
  }
  return originCache;
}

export function isOriginAllowed(origin, env) {
  return typeof origin === 'string' && allowedOrigins(env).has(origin);
}

export function baseHeaders() {
  return {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  };
}

export function corsHeaders(origin, env) {
  if (!isOriginAllowed(origin, env)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-expose-headers': 'retry-after',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

export function json(status, obj, origin, env, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...baseHeaders(), ...corsHeaders(origin, env), 'content-type': 'application/json; charset=utf-8', ...extra },
  });
}

export function empty(status, origin = null, env = {}) {
  return new Response(null, { status, headers: { ...baseHeaders(), ...corsHeaders(origin, env) } });
}

export function isJsonContentType(request) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  return /^application\/json\s*(;\s*charset=utf-8\s*)?$/.test(ct);
}

// ---------------------------------------------------------------------------
// Body size caps. Checks Content-Length first, then counts streamed bytes.
// Returns { ok:true, text } or { ok:false, status }.
// ---------------------------------------------------------------------------

export async function readCappedText(request, cap) {
  const cl = request.headers.get('content-length');
  if (cl !== null && (!/^\d+$/.test(cl) || Number(cl) > cap)) return { ok: false, status: 413 };
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    buf.set(c, o);
    o += c.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buf) };
  } catch {
    return { ok: false, status: 400 };
  }
}

export async function readJsonBody(request, cap) {
  if (!isJsonContentType(request)) return { ok: false, status: 415, error: 'unsupported_media_type' };
  const r = await readCappedText(request, cap);
  if (!r.ok) return { ok: false, status: r.status, error: r.status === 413 ? 'payload_too_large' : 'bad_request' };
  try {
    const obj = JSON.parse(r.text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, status: 400, error: 'bad_request' };
    return { ok: true, obj };
  } catch {
    return { ok: false, status: 400, error: 'bad_request' };
  }
}

// ---------------------------------------------------------------------------
// Token / field shape checks
// ---------------------------------------------------------------------------

const TOKENISH = /^[A-Za-z0-9._~+/=\-]{8,4096}$/;

export function bearerToken(request) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer ([^\s]+)$/.exec(h);
  if (!m || !TOKENISH.test(m[1])) return null;
  return m[1];
}

export const isTokenish = (s) => typeof s === 'string' && TOKENISH.test(s);
// RFC 7636: verifier is 43-128 chars of the unreserved set.
export const isVerifier = (s) => typeof s === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(s);
export const isAuthCode = (s) => typeof s === 'string' && /^[A-Za-z0-9\-._~+/=]{4,512}$/.test(s);

// ---------------------------------------------------------------------------
// Constant-time string compare (for any secret- or token-shaped comparison).
// ---------------------------------------------------------------------------

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Per-isolate token buckets (bounded). DEFAULT DECISION: per-isolate, not a
// limiter Durable Object. Rationale: zero extra requests against the 100k/day
// budget and near-zero CPU. Weakness (documented in SECURITY.md): each
// Cloudflare isolate/colo keeps its own counters, so a distributed attacker
// gets N x the limit; use Cloudflare's own rate limiting rules for hard limits.
// ---------------------------------------------------------------------------

export class TokenBucket {
  constructor(perMinute, maxKeys = 10000) {
    this.capacity = Math.max(1, perMinute);
    this.refillPerMs = this.capacity / 60000;
    this.maxKeys = maxKeys;
    this.map = new Map();
  }
  take(key, now = Date.now()) {
    let b = this.map.get(key);
    if (!b) {
      if (this.map.size >= this.maxKeys) this.map.delete(this.map.keys().next().value);
      b = { tokens: this.capacity, at: now };
    } else {
      this.map.delete(key); // refresh LRU position
      b.tokens = Math.min(this.capacity, b.tokens + (now - b.at) * this.refillPerMs);
      b.at = now;
    }
    this.map.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true, retryAfter: 0 };
    }
    return { ok: false, retryAfter: Math.ceil((1 - b.tokens) / this.refillPerMs / 1000) };
  }
  /** True when `key` still has at least one token (does not consume). */
  peek(key, now = Date.now()) {
    const b = this.map.get(key);
    if (!b) return true;
    return Math.min(this.capacity, b.tokens + (now - b.at) * this.refillPerMs) >= 1;
  }
}

const buckets = new Map();
export function limiter(name, perMinute) {
  const key = `${name}:${perMinute}`;
  let l = buckets.get(key);
  if (!l) {
    l = new TokenBucket(perMinute);
    buckets.set(key, l);
  }
  return l;
}

export function clientIp(request) {
  // On Cloudflare this header is set by the edge and cannot be spoofed by the client.
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  return ip.slice(0, 64);
}

/** Bounded insertion-ordered set (isolate-local seen-id cache). */
export class LruSet {
  constructor(max) {
    this.max = max;
    this.map = new Map();
  }
  has(k, now = Date.now()) {
    const exp = this.map.get(k);
    if (exp === undefined) return false;
    if (exp < now) {
      this.map.delete(k);
      return false;
    }
    return true;
  }
  add(k, ttlMs, now = Date.now()) {
    this.map.delete(k);
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(k, now + ttlMs);
  }
}
