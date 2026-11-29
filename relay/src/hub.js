// src/hub.js
// Durable Object `Hub`: one instance per broadcaster (idFromName("b:" + id)).
// Uses the WebSocket Hibernation API. SQLite-backed class (free plan).
//
// Socket lifecycle:
//   pending  -> client must send {type:"auth", token} within AUTH_DEADLINE_MS
//               (enforced with the DO alarm API, so it works across hibernation)
//   authing  -> identify(token) against Kick; the token is then DISCARDED
//   bound    -> attachment holds ONLY {s, bid, ct, n, xp, fp}: state, broadcaster
//               id, connect time, nonce, expiry time, optional filterPrefix.
//               Never the token.
//
// Review fixes in this file:
//   M2  unauthenticated (pending) sockets cannot crowd a broadcaster out:
//       - at most MAX_PENDING_PER_IP pending sockets per IP tag per Hub;
//       - when MAX_PENDING_SOCKETS is reached, a new connect EVICTS the oldest
//         pending socket instead of being refused, so a real broadcaster can
//         always get a slot;
//       - when a socket authenticates, pending sockets from OTHER IP tags are
//         closed if the pending pool is at least half full.
//   M4  a bound socket never outlives its token: it is closed (4440
//       token_expired) by the alarm at the token's expiry from introspect, and
//       never later than BOUND_MAX_SECONDS after binding. The client then
//       refreshes and reconnects with a fresh token.
//
// Heartbeat: client sends {"t":"ping"}; the runtime auto-responds {"t":"pong"}
// without waking the DO (setWebSocketAutoResponse).
// No backlog: an event that arrives while no socket is bound is dropped.

import { identify } from './kick.js';
import { isTokenish, v } from './limits.js';

export const CLOSE = Object.freeze({
  BAD_MESSAGE: 4400, AUTH_FAILED: 4401, BID_MISMATCH: 4403, AUTH_TIMEOUT: 4408,
  TOO_MANY: 4429, EVICTED: 4409, TOKEN_EXPIRED: 4440, UNAVAILABLE: 4503,
});

function randomNonce() {
  const b = new Uint8Array(9);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b));
}

/** The ONLY shape ever passed to serializeAttachment (asserted by tests). */
export function makeAttachment({ s, bid = null, w = null, ct, n, ip = null, xp = null, fp = null }) {
  const a = { s, ct, n };
  if (s === 'b') {
    a.bid = bid;
    a.xp = xp; // epoch ms at which the socket is closed (token expiry, capped)
    if (fp) a.fp = fp;
  } else {
    a.w = w; // the broadcaster id this pending socket asked for (public, from the URL)
    a.ip = ip; // short hash of the client IP (memory only; cleared once bound)
  }
  return a;
}

/** M4: when a bound socket must be closed. expiresIn (s) comes from Kick introspect (may be null). */
export function boundExpiry(now, expiresInSec, maxSec) {
  const cap = now + Math.max(1, maxSec) * 1000;
  if (Number.isFinite(expiresInSec) && expiresInSec >= 0) return Math.min(cap, now + expiresInSec * 1000);
  return cap;
}

function safeSend(ws, obj) {
  try {
    ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  } catch {
    /* socket gone */
  }
}

function safeClose(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    /* already closed */
  }
}

export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sqlReady = false;
    this.inserts = 0;
    this.win = { start: 0, count: 0, dropped: 0, notified: false };
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  sql() {
    if (!this.sqlReady) {
      // Only message ids + receive times are stored: never tokens or chat content.
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
      this.sqlReady = true;
    }
    return this.ctx.storage.sql;
  }

  sockets() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      let att = null;
      try {
        att = ws.deserializeAttachment();
      } catch {
        att = null;
      }
      // 'x' = closed by us, waiting for the runtime to drop it: never counted.
      if (att && att.s === 'x') continue;
      out.push({ ws, att: att || {} });
    }
    return out;
  }

  bound(bid) {
    return this.sockets().filter((x) => x.att.s === 'b' && x.att.bid === bid);
  }

  pending() {
    return this.sockets().filter((x) => x.att.s === 'p' || x.att.s === 'a');
  }

  /** Mark a socket as finished so it stops counting, then close it. */
  retire(ws, code, reason, errCode) {
    try {
      ws.serializeAttachment({ s: 'x' });
    } catch {
      /* ignore */
    }
    if (errCode) safeSend(ws, { t: 'err', code: errCode });
    safeClose(ws, code, reason);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/connect') return this.connect(request);
    if (url.pathname === '/event' && request.method === 'POST') return this.event(request);
    if (url.pathname === '/count') {
      const bid = Number(url.searchParams.get('bid'));
      return Response.json({ bound: this.bound(bid).length });
    }
    return new Response(null, { status: 404 });
  }

  async connect(request) {
    if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response(null, { status: 426 });
    const want = Number(request.headers.get('x-kr-bid'));
    if (!Number.isSafeInteger(want) || want <= 0) return new Response(null, { status: 400 });
    const ip = (request.headers.get('x-kr-ip') || 'unknown').slice(0, 32);

    // M2a: per-IP cap on pending sockets.
    const pend = this.pending();
    if (pend.filter((x) => x.att.ip === ip).length >= v(this.env, 'MAX_PENDING_PER_IP')) {
      return new Response(null, { status: 429 });
    }
    // M2b: pool full -> evict the OLDEST pending socket(s) instead of refusing.
    const max = Math.max(1, v(this.env, 'MAX_PENDING_SOCKETS'));
    if (pend.length >= max) {
      const victims = pend.filter((x) => x.att.s === 'p').sort((a, b) => (a.att.ct || 0) - (b.att.ct || 0)).slice(0, pend.length - max + 1);
      if (!victims.length) return new Response(null, { status: 429 }); // every slot is mid-auth right now
      for (const { ws } of victims) this.retire(ws, CLOSE.EVICTED, 'evicted', 'evicted');
    }

    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const now = Date.now();
    server.serializeAttachment(makeAttachment({ s: 'p', w: want, ct: now, n: randomNonce(), ip }));
    await this.scheduleAlarm(now + v(this.env, 'AUTH_DEADLINE_MS'));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async scheduleAlarm(due) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > due) await this.ctx.storage.setAlarm(due);
  }

  async webSocketMessage(ws, message) {
    let att;
    try {
      att = ws.deserializeAttachment() || {};
    } catch {
      att = {};
    }
    // Bound sockets cannot change anything by sending messages: everything except
    // the auto-responded ping is ignored. A bound socket can never re-bind.
    if (att.s !== 'p') return;
    if (typeof message !== 'string' || message.length > 8192) {
      return this.retire(ws, CLOSE.BAD_MESSAGE, 'bad_message', 'bad_message');
    }
    let m;
    try {
      m = JSON.parse(message);
    } catch {
      m = null;
    }
    if (!m || m.type !== 'auth' || !isTokenish(m.token)) {
      return this.retire(ws, CLOSE.BAD_MESSAGE, 'auth_required', 'auth_required');
    }
    if (Date.now() - att.ct > v(this.env, 'AUTH_DEADLINE_MS')) {
      return this.retire(ws, CLOSE.AUTH_TIMEOUT, 'auth_timeout', 'auth_timeout');
    }
    ws.serializeAttachment(makeAttachment({ s: 'a', w: att.w, ct: att.ct, n: att.n, ip: att.ip }));

    let who;
    const token = m.token;
    const filterPrefix = m.filterPrefix;
    m = null;
    try {
      // wantScopes:true also gives the token's remaining lifetime (introspect) for M4.
      who = await identify(token, this.env, { wantScopes: true });
    } catch (e) {
      const unauthorized = e && e.message === 'unauthorized';
      return this.retire(ws, unauthorized ? CLOSE.AUTH_FAILED : CLOSE.UNAVAILABLE, unauthorized ? 'auth_failed' : 'kick_unavailable', unauthorized ? 'auth_failed' : 'kick_unavailable');
    }
    // The token is not referenced again after this point (it was never stored).

    let cur;
    try {
      cur = ws.deserializeAttachment() || {};
    } catch {
      cur = {};
    }
    if (cur.s !== 'a') return; // evicted or closed while Kick was answering

    if (who.broadcasterId !== att.w) {
      return this.retire(ws, CLOSE.BID_MISMATCH, 'bid_mismatch', 'bid_mismatch');
    }
    // Count AFTER the await (no await between this check and the bind below).
    if (this.bound(att.w).length >= v(this.env, 'MAX_SOCKETS_PER_BROADCASTER')) {
      return this.retire(ws, CLOSE.TOO_MANY, 'too_many_sockets', 'too_many_sockets');
    }
    const fp = typeof filterPrefix === 'string' && filterPrefix.length > 0 && filterPrefix.length <= 32 ? filterPrefix : null;
    const now = Date.now();
    const xp = boundExpiry(now, who.expiresIn, v(this.env, 'BOUND_MAX_SECONDS'));
    ws.serializeAttachment(makeAttachment({ s: 'b', bid: att.w, ct: att.ct, n: att.n, xp, fp }));
    safeSend(ws, { t: 'hello', bid: att.w, xp });

    // M2c: an authenticated socket may evict pending sockets from other IPs
    // when the pending pool is at least half full (a crowding attempt).
    const pend = this.pending();
    if (pend.length >= Math.ceil(v(this.env, 'MAX_PENDING_SOCKETS') / 2)) {
      for (const x of pend) if (x.att.s === 'p' && x.att.ip !== att.ip) this.retire(x.ws, CLOSE.EVICTED, 'evicted', 'evicted');
    }
    await this.scheduleAlarm(xp);
  }

  async webSocketClose(ws, code) {
    safeClose(ws, code === 1005 || code === 1006 ? 1000 : code, 'bye');
  }

  async webSocketError(ws) {
    safeClose(ws, 1011, 'error');
  }

  /** One alarm serves both the pending-auth deadline and bound-socket expiry (M4). */
  async alarm() {
    const now = Date.now();
    const deadline = v(this.env, 'AUTH_DEADLINE_MS');
    let next = null;
    const later = (t) => {
      if (next === null || t < next) next = t;
    };
    for (const { ws, att } of this.sockets()) {
      if (att.s === 'b') {
        const xp = Number.isFinite(att.xp) ? att.xp : (att.ct || 0) + v(this.env, 'BOUND_MAX_SECONDS') * 1000;
        if (now >= xp - 200) this.retire(ws, CLOSE.TOKEN_EXPIRED, 'token_expired', 'token_expired');
        else later(xp);
        continue;
      }
      const due = (att.ct || 0) + deadline;
      // 200 ms tolerance so one alarm closes sockets that are due almost together.
      if (now >= due - 200) this.retire(ws, CLOSE.AUTH_TIMEOUT, 'auth_timeout', 'auth_timeout');
      else later(due);
    }
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, now + 250));
  }

  async event(request) {
    let msg;
    try {
      msg = await request.json();
    } catch {
      return new Response(null, { status: 400 });
    }
    const ev = msg && msg.ev;
    if (!ev || !Number.isSafeInteger(ev.bid) || typeof msg.mid !== 'string') return new Response(null, { status: 400 });
    const targets = this.bound(ev.bid);
    if (targets.length === 0) return Response.json({ dropped: 'no_listeners' }); // no backlog, no write

    // Authoritative replay check (only for events we would deliver).
    const now = Date.now();
    const sql = this.sql();
    const hit = sql.exec('SELECT 1 AS x FROM seen WHERE id = ?', msg.mid).toArray();
    if (hit.length) return new Response(null, { status: 409 });
    sql.exec('INSERT INTO seen (id, at) VALUES (?, ?)', msg.mid, now);
    if (++this.inserts % 100 === 0) {
      const cutoff = now - v(this.env, 'REPLAY_WINDOW_SECONDS') * 2000;
      sql.exec('DELETE FROM seen WHERE at < ?', cutoff);
      sql.exec('DELETE FROM seen WHERE id NOT IN (SELECT id FROM seen ORDER BY at DESC LIMIT 5000)');
    }

    // Per-broadcaster fan-out cap (per second window). Extras are dropped and counted.
    const sec = Math.floor(now / 1000);
    if (this.win.start !== sec) this.win = { start: sec, count: 0, dropped: 0, notified: false };
    if (this.win.count >= v(this.env, 'FANOUT_MAX_PER_SEC')) {
      this.win.dropped++;
      if (!this.win.notified) {
        this.win.notified = true;
        for (const { ws } of targets) safeSend(ws, { t: 'err', code: 'overflow' });
      }
      return Response.json({ dropped: 'overflow' });
    }
    this.win.count++;

    const { bid: _bid, ...wire } = ev;
    const text = JSON.stringify(wire);
    let delivered = 0;
    for (const { ws, att } of targets) {
      if (att.bid !== ev.bid) continue; // defensive: never cross broadcasters
      if (Number.isFinite(att.xp) && now >= att.xp) continue; // expired, the alarm is closing it
      if (att.fp && !(typeof ev.c === 'string' && ev.c.startsWith(att.fp))) continue;
      safeSend(ws, text);
      delivered++;
    }
    return Response.json({ delivered });
  }
}
