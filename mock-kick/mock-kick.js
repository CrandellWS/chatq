#!/usr/bin/env node
// mock-kick/mock-kick.js
// A complete, LOCAL mock of the Kick endpoints the relay uses, plus a webhook
// sender that signs chat.message.sent v1 payloads the way Kick documents it
// (RSASSA-PKCS1-v1_5 / SHA-256 over `id.timestamp.rawbody`, base64).
//
// Hosting model (flagged default): a plain Node HTTP server on 127.0.0.1 that
// serves BOTH the id.kick.com and api.kick.com paths on one port. The Worker
// under Miniflare reaches it through KICK_ID_BASE / KICK_API_BASE.
//
// Everything here is fake: client ids, secrets and RSA keys are generated or
// set at runtime. Every request is recorded in `mock.requests` so tests can
// assert exactly what the Worker forwarded.
//
// The mock keeps its OWN copy of the Kick details (MOCK_KICK_SPEC). A test
// asserts it agrees with src/kick.js and the client's KICK_CONFIG.

import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const MOCK_KICK_SPEC = Object.freeze({
  paths: {
    authorize: '/oauth/authorize',
    token: '/oauth/token',
    revoke: '/oauth/revoke',
    introspect: '/oauth/token/introspect',
    users: '/public/v1/users',
    channels: '/public/v1/channels',
    subscriptions: '/public/v1/events/subscriptions',
    publicKey: '/public/v1/public-key',
    chat: '/public/v1/chat',
  },
  scopesAll: [
    'user:read', 'channel:read', 'channel:write', 'channel:rewards:read',
    'channel:rewards:write', 'chat:write', 'streamkey:read', 'events:subscribe',
    'moderation:ban', 'moderation:chat_message:manage', 'kicks:read', 'ads:read', 'ads:write',
  ],
  webhookHeaders: {
    id: 'Kick-Event-Message-Id',
    timestamp: 'Kick-Event-Message-Timestamp',
    signature: 'Kick-Event-Signature',
    type: 'Kick-Event-Type',
    version: 'Kick-Event-Version',
  },
  chatEvent: { name: 'chat.message.sent', version: 1 },
  subscribeMethod: 'webhook',
  chatMaxChars: 500,
});

const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');
const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function genKeyPair() {
  return crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
}

export const DEFAULT_USERS = Object.freeze({
  A: { user_id: 1001, name: 'streamer_a', slug: 'streamer-a' },
  B: { user_id: 2002, name: 'streamer_b', slug: 'streamer-b' },
  C: { user_id: 3003, name: 'chatter_c', slug: 'chatter-c' },
});

export async function startMockKick(opts = {}) {
  const state = {
    clients: new Map(Object.entries(opts.clients || {})), // client_id -> { secret, redirectUris: [] }
    users: { ...DEFAULT_USERS, ...(opts.users || {}) },
    currentUser: opts.currentUser || 'A',
    codes: new Map(),
    access: new Map(),
    refresh: new Map(),
    subs: new Map(),
    sent: [],
    cors: opts.cors ?? false,
    chat429: false,
    expiresIn: opts.expiresIn ?? 3600,
    keyFormat: opts.keyFormat || 'json', // 'json' envelope or raw 'pem'
    key: genKeyPair(),
    previousKey: null,
    introspectEnabled: true,
  };
  const requests = [];

  const userByToken = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const t = state.access.get(m[1]);
    if (!t || t.exp < Date.now()) return null;
    return { ...t, token: m[1], user: state.users[t.userKey] };
  };

  function send(res, status, body, headers = {}) {
    const h = { ...headers };
    if (state.cors) {
      h['access-control-allow-origin'] = '*';
      h['access-control-allow-headers'] = 'authorization, content-type';
      h['access-control-allow-methods'] = 'GET, POST, DELETE, OPTIONS';
      h['access-control-expose-headers'] = 'retry-after';
    }
    if (body === null || body === undefined) {
      res.writeHead(status, h);
      return res.end();
    }
    if (typeof body === 'string') {
      res.writeHead(status, { 'content-type': 'text/plain', ...h });
      return res.end(body);
    }
    res.writeHead(status, { 'content-type': 'application/json', ...h });
    res.end(JSON.stringify(body));
  }

  function issue(userKey, scope, clientId) {
    const at = `mock_at_${rand()}`;
    const rt = `mock_rt_${rand()}`;
    state.access.set(at, { userKey, scope, clientId, exp: Date.now() + state.expiresIn * 1000 });
    state.refresh.set(rt, { userKey, scope, clientId });
    return { access_token: at, token_type: 'Bearer', refresh_token: rt, expires_in: state.expiresIn, scope };
  }

  async function handle(req, res, body, url) {
    const P = MOCK_KICK_SPEC.paths;
    if (req.method === 'OPTIONS') return send(res, 204, null);
    const form = () => new URLSearchParams(body);
    const jsonBody = () => {
      try {
        return JSON.parse(body);
      } catch {
        return null;
      }
    };

    if (req.method === 'GET' && url.pathname === P.authorize) {
      const q = url.searchParams;
      const client = state.clients.get(q.get('client_id'));
      if (!client) return send(res, 400, { error: 'invalid_client' });
      if (!client.redirectUris.includes(q.get('redirect_uri'))) return send(res, 400, { error: 'invalid_redirect_uri' });
      if (q.get('response_type') !== 'code') return send(res, 400, { error: 'unsupported_response_type' });
      if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return send(res, 400, { error: 'invalid_request' });
      if (!q.get('state')) return send(res, 400, { error: 'invalid_request' });
      const scopes = (q.get('scope') || '').split(' ').filter(Boolean);
      if (scopes.some((s) => !MOCK_KICK_SPEC.scopesAll.includes(s))) return send(res, 400, { error: 'invalid_scope' });
      const code = `mock_code_${rand(18)}`;
      state.codes.set(code, {
        challenge: q.get('code_challenge'), clientId: q.get('client_id'), redirectUri: q.get('redirect_uri'),
        scope: scopes.join(' '), userKey: state.currentUser, used: false, exp: Date.now() + 600000,
      });
      const to = new URL(q.get('redirect_uri'));
      to.searchParams.set('code', code);
      to.searchParams.set('state', q.get('state'));
      return send(res, 302, null, { location: to.toString() });
    }

    if (req.method === 'POST' && url.pathname === P.token) {
      const f = form();
      const client = state.clients.get(f.get('client_id'));
      if (!client || client.secret !== f.get('client_secret')) return send(res, 401, { error: 'invalid_client' });
      if (f.get('grant_type') === 'authorization_code') {
        const c = state.codes.get(f.get('code'));
        if (!c || c.used || c.exp < Date.now() || c.clientId !== f.get('client_id')) return send(res, 400, { error: 'invalid_grant' });
        if (c.redirectUri !== f.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant' });
        const verifier = f.get('code_verifier') || '';
        const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
        if (challenge !== c.challenge) return send(res, 400, { error: 'invalid_grant' });
        c.used = true;
        return send(res, 200, issue(c.userKey, c.scope, c.clientId));
      }
      if (f.get('grant_type') === 'refresh_token') {
        const r = state.refresh.get(f.get('refresh_token'));
        if (!r || r.clientId !== f.get('client_id')) return send(res, 400, { error: 'invalid_grant' });
        state.refresh.delete(f.get('refresh_token')); // old refresh token is spent
        return send(res, 200, issue(r.userKey, r.scope, r.clientId));
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }

    if (req.method === 'POST' && url.pathname === P.revoke) {
      const f = form();
      const client = state.clients.get(f.get('client_id'));
      if (!client || client.secret !== f.get('client_secret')) return send(res, 401, { error: 'invalid_client' });
      state.access.delete(f.get('token'));
      state.refresh.delete(f.get('token'));
      return send(res, 200, {});
    }

    if (req.method === 'POST' && url.pathname === P.introspect) {
      if (!state.introspectEnabled) return send(res, 404, { error: 'not_found' });
      const u = userByToken(req);
      if (!u) return send(res, 200, { data: { active: false } });
      return send(res, 200, { data: { active: true, scope: u.scope, exp: Math.floor(u.exp / 1000), client_id: u.clientId, token_type: 'user' } });
    }

    if (req.method === 'GET' && url.pathname === P.users) {
      const u = userByToken(req);
      if (!u) return send(res, 401, { message: 'Unauthorized' });
      return send(res, 200, { data: [{ user_id: u.user.user_id, name: u.user.name, email: null, profile_picture: '' }] });
    }

    if (req.method === 'GET' && url.pathname === P.channels) {
      const u = userByToken(req);
      if (!u) return send(res, 401, { message: 'Unauthorized' });
      return send(res, 200, { data: [{ broadcaster_user_id: u.user.user_id, slug: u.user.slug }] });
    }

    if (url.pathname === P.subscriptions) {
      const u = userByToken(req);
      if (!u) return send(res, 401, { message: 'Unauthorized' });
      if (req.method === 'GET') {
        const rows = [...state.subs.entries()]
          .filter(([, s]) => s.broadcaster_user_id === u.user.user_id)
          .map(([id, s]) => ({ id, event: s.event, version: s.version, broadcaster_user_id: s.broadcaster_user_id, method: s.method }));
        return send(res, 200, { data: rows });
      }
      if (req.method === 'POST') {
        if (!u.scope.split(' ').includes('events:subscribe')) return send(res, 403, { message: 'Forbidden' });
        const j = jsonBody();
        const ev = j?.events?.[0];
        if (!ev || ev.name !== MOCK_KICK_SPEC.chatEvent.name || ev.version !== 1 || j.method !== 'webhook') return send(res, 400, { message: 'bad body' });
        if (j.broadcaster_user_id !== u.user.user_id) return send(res, 403, { message: 'not your channel' });
        const existing = [...state.subs.entries()].find(([, s]) => s.broadcaster_user_id === j.broadcaster_user_id && s.event === ev.name);
        if (existing) return send(res, 200, { data: [{ name: ev.name, version: 1, subscription_id: existing[0], error: 'subscription already exists' }] });
        const id = `sub_${rand(8)}`;
        state.subs.set(id, { broadcaster_user_id: j.broadcaster_user_id, event: ev.name, version: 1, method: 'webhook' });
        return send(res, 200, { data: [{ name: ev.name, version: 1, subscription_id: id, error: null }] });
      }
      if (req.method === 'DELETE') {
        const id = url.searchParams.get('id');
        const s = state.subs.get(id);
        if (!s || s.broadcaster_user_id !== u.user.user_id) return send(res, 404, { message: 'not found' });
        state.subs.delete(id);
        return send(res, 204, null);
      }
    }

    if (req.method === 'GET' && url.pathname === P.publicKey) {
      const pem = state.key.publicKey.export({ type: 'spki', format: 'pem' });
      if (state.keyFormat === 'pem') return send(res, 200, pem);
      return send(res, 200, { data: { public_key: pem } });
    }

    if (req.method === 'POST' && url.pathname === P.chat) {
      const u = userByToken(req);
      if (!u) return send(res, 401, { message: 'Unauthorized' });
      if (!u.scope.split(' ').includes('chat:write')) return send(res, 403, { message: 'missing scope' });
      if (state.chat429) return send(res, 429, { message: 'Too Many Requests' }, { 'retry-after': '7' });
      const j = jsonBody();
      if (!j || typeof j.content !== 'string' || [...j.content].length > MOCK_KICK_SPEC.chatMaxChars) return send(res, 400, { message: 'bad content' });
      if (j.type === 'user' && !Number.isInteger(j.broadcaster_user_id)) return send(res, 400, { message: 'broadcaster_user_id required' });
      const message_id = `msg_${rand(8)}`;
      state.sent.push({ ...j, message_id, by: u.user.user_id });
      return send(res, 200, { data: { is_sent: true, message_id } });
    }

    // Control API (used by `npm run mock (from relay/)` users; tests call the JS API directly).
    if (url.pathname.startsWith('/__mock/')) {
      if (url.pathname === '/__mock/requests') return send(res, 200, { requests });
      if (url.pathname === '/__mock/rotate-key') {
        api.rotateKey();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/__mock/config' && req.method === 'POST') {
        const j = jsonBody() || {};
        api.configure(j);
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/__mock/send-webhook' && req.method === 'POST') {
        const j = jsonBody() || {};
        let t;
        try {
          t = new URL(String(j.target));
        } catch {
          return send(res, 400, { message: 'bad target' });
        }
        // The mock only ever posts to a loopback relay.
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(t.hostname)) return send(res, 400, { message: 'target must be loopback' });
        const out = await api.sendWebhook(t.toString(), j);
        return send(res, 200, out);
      }
    }
    return send(res, 404, { message: 'not found' });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://mock.local');
      if (!url.pathname.startsWith('/__mock/')) {
        requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: { ...req.headers }, body, at: Date.now() });
      }
      handle(req, res, body, url).catch(() => send(res, 500, { message: 'mock error' }));
    });
  });
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((r) => server.listen(opts.port ?? 0, '127.0.0.1', r));
  const port = server.address().port;

  const api = {
    url: `http://127.0.0.1:${port}`,
    port,
    state,
    requests,
    spec: MOCK_KICK_SPEC,
    addClient(id, secret, redirectUris) {
      state.clients.set(id, { secret, redirectUris });
    },
    configure(c) {
      if ('cors' in c) state.cors = !!c.cors;
      if ('chat429' in c) state.chat429 = !!c.chat429;
      if ('expiresIn' in c) state.expiresIn = Number(c.expiresIn);
      if ('currentUser' in c) state.currentUser = c.currentUser;
      if ('keyFormat' in c) state.keyFormat = c.keyFormat;
      if ('introspectEnabled' in c) state.introspectEnabled = !!c.introspectEnabled;
    },
    setCors(on) {
      state.cors = !!on;
    },
    rotateKey() {
      state.previousKey = state.key;
      state.key = genKeyPair();
    },
    /** Mint tokens directly (test helper; equivalent to a completed sign-in). */
    mintToken(userKey, scope = 'user:read channel:read events:subscribe', clientId = [...state.clients.keys()][0]) {
      return issue(userKey, scope, clientId);
    },
    expireAccessToken(token) {
      const t = state.access.get(token);
      if (t) t.exp = 0;
    },
    count(path, method) {
      return requests.filter((r) => r.path === path && (!method || r.method === method)).length;
    },
    clearRequests() {
      requests.length = 0;
    },
    buildChatPayload,
    sign(messageId, timestamp, raw, which = 'current') {
      if (which === 'other' && !state.otherKey) state.otherKey = genKeyPair(); // an unrelated key Kick never published
      const k = which === 'previous' ? state.previousKey : which === 'other' ? state.otherKey : state.key;
      return crypto.sign('sha256', Buffer.from(`${messageId}.${timestamp}.${raw}`), { key: k.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64');
    },
    /**
     * Send one signed chat.message.sent webhook to `target` (the Worker's /webhook URL).
     * opts: broadcaster (user key or object), sender, content, badges, messageId, at (ms),
     *       timestampFormat ('rfc3339'|'epoch'), stale, future, tamper ('body'|'id'|'timestamp'),
     *       signWith ('current'|'previous'|'other'), omitHeaders [names], rawBody (override), fetchImpl
     */
    async sendWebhook(target, o = {}) {
      const payload = buildChatPayload({ ...o, users: state.users });
      let raw = o.rawBody ?? JSON.stringify(payload);
      const messageId = o.messageId || payload.message_id;
      let at = o.at ?? Date.now();
      if (o.stale) at -= 10 * 60 * 1000;
      if (o.future) at += 10 * 60 * 1000;
      const ts = o.timestampFormat === 'epoch' ? String(Math.floor(at / 1000)) : new Date(at).toISOString();
      const sig = api.sign(messageId, ts, raw, o.signWith || 'current');
      let sendId = messageId;
      let sendTs = ts;
      if (o.tamper === 'body') raw = raw.replace(/"content":"/, '"content":"X');
      if (o.tamper === 'id') sendId = `${messageId}x`;
      if (o.tamper === 'timestamp') sendTs = o.timestampFormat === 'epoch' ? String(Number(ts) + 1) : new Date(at + 1000).toISOString();
      const H = MOCK_KICK_SPEC.webhookHeaders;
      const headers = {
        'content-type': 'application/json',
        [H.id]: sendId,
        [H.timestamp]: sendTs,
        [H.signature]: sig,
        [H.type]: MOCK_KICK_SPEC.chatEvent.name,
        [H.version]: '1',
      };
      for (const h of o.omitHeaders || []) delete headers[h];
      const res = await (o.fetchImpl || fetch)(target, { method: 'POST', headers, body: raw });
      const text = await res.text();
      return { status: res.status, body: text, messageId, payload };
    },
    /** Simulate "Kick unreachable": stop listening but keep all state. */
    async pause() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
    async resume() {
      await new Promise((r) => server.listen(port, '127.0.0.1', r));
    },
    async stop() {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise((r) => server.close(r));
    },
  };
  return api;
}

let counter = 0;
export function buildChatPayload(o = {}) {
  const users = o.users || DEFAULT_USERS;
  const bc = typeof o.broadcaster === 'object' ? o.broadcaster : users[o.broadcaster || 'A'];
  const sd = typeof o.sender === 'object' ? o.sender : users[o.sender || 'C'];
  const payload = {
    message_id: o.messageId || `01MOCK${Date.now().toString(36).toUpperCase()}${(counter++).toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    replies_to: o.repliesTo || null,
    broadcaster: { is_anonymous: false, user_id: bc.user_id, username: bc.name, is_verified: false, profile_picture: '', channel_slug: bc.slug, identity: null },
    sender: {
      is_anonymous: false,
      user_id: sd.user_id,
      username: sd.name,
      is_verified: !!o.verified,
      profile_picture: '',
      channel_slug: sd.slug,
      identity: { username_color: '#FFFFFF', badges: o.badges || [] },
    },
    content: o.content ?? 'hello',
    emotes: o.emotes || [],
    created_at: o.createdAt || new Date(o.at ?? Date.now()).toISOString(),
  };
  return payload;
}

// ---------------------------------------------------------------------------
// CLI: `npm run mock (from relay/)` -> standalone mock on a fixed port with fake credentials.
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const arg = (name, dflt) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : dflt;
  };
  const port = Number(arg('port', '8802'));
  const clientId = arg('client-id', 'test-client-id');
  const clientSecret = arg('client-secret', 'test-client-secret-not-real');
  const redirect = arg('redirect-uri', 'http://127.0.0.1:8803/index.html');
  const mock = await startMockKick({ port, cors: process.argv.includes('--cors'), clients: { [clientId]: { secret: clientSecret, redirectUris: [redirect] } } });
  process.stdout.write(`mock Kick listening on ${mock.url}\n  client_id=${clientId} redirect_uri=${redirect} cors=${mock.state.cors}\n` +
    `  send a webhook: curl -X POST ${mock.url}/__mock/send-webhook -H 'content-type: application/json' -d '{"target":"http://127.0.0.1:8801/webhook","content":"!q hi"}'\n`);
}
