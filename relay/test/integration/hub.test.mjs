// The real Hub Durable Object under Miniflare: binding, isolation, caps, eviction (M2), expiry (M4),
// and no token persistence. One Miniflare instance for the whole file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openSocket, boundSocket, sleep, readAllFiles, tokenMaterial } from '../helpers/stack.mjs';
import { load } from '../../../app/test/helpers/load.mjs';

let st, tokA, tokB;
before(async () => {
  st = await startStack({ vars: { AUTH_DEADLINE_MS: 1500, MAX_PENDING_SOCKETS: 4, MAX_PENDING_PER_IP: 2, RL_WS_PER_MIN: 1000, BOUND_MAX_SECONDS: 3600 } });
  tokA = st.mock.mintToken('A').access_token;
  tokB = st.mock.mintToken('B').access_token;
});
after(async () => st && st.stop());

test('A\'s events reach only A, B\'s only B; a bound socket cannot rebind by any message; two tabs both receive', async () => {
  const a1 = await boundSocket(st, 'A', tokA, { ip: '10.1.0.1' });
  const a2 = await boundSocket(st, 'A', tokA, { ip: '10.1.0.1' });
  const b = await boundSocket(st, 'B', tokB, { ip: '10.1.0.2' });
  a1.send({ type: 'auth', token: tokB }); a1.send({ type: 'auth', token: tokB, bid: 2002 }); a1.send({ t: 'subscribe', bid: 2002 }); a1.send('garbage');
  await sleep(100);
  for (let i = 0; i < 3; i++) {
    assert.equal((await st.hook({ broadcaster: 'A', content: `forA${i}` })).status, 200);
    assert.equal((await st.hook({ broadcaster: 'B', content: `forB${i}` })).status, 200);
  }
  await a1.waitFor((m) => m.c === 'forA2'); await a2.waitFor((m) => m.c === 'forA2'); await b.waitFor((m) => m.c === 'forB2');
  await sleep(150);
  assert.deepEqual(a1.chats().map((m) => m.c), ['forA0', 'forA1', 'forA2']);
  assert.deepEqual(a2.chats().map((m) => m.c), ['forA0', 'forA1', 'forA2']);
  assert.deepEqual(b.chats().map((m) => m.c), ['forB0', 'forB1', 'forB2']);
  for (const s of [a1, a2, b]) s.ws.close();
});

test('a token for A presented on B\'s hub is refused (4403); an invalid token gets 4401', async () => {
  const s = openSocket(st, 2002, { ip: '10.1.1.1' });
  await s.opened; s.send({ type: 'auth', token: tokA });
  assert.equal((await s.closed).code, 4403);
  const x = openSocket(st, 1001, { ip: '10.1.1.2' });
  await x.opened; x.send({ type: 'auth', token: 'mock_at_definitely_invalid' });
  assert.equal((await x.closed).code, 4401);
});

test('a socket that never authenticates is closed on the alarm deadline (4408)', async () => {
  const s = openSocket(st, 1001, { ip: '10.1.2.1' });
  await s.opened;
  const t0 = Date.now();
  await s.waitFor((m) => m.t === 'err' && m.code === 'auth_timeout', 6000);
  const took = Date.now() - t0;
  assert.ok(took >= 1100 && took < 5000, `closed after ${took} ms (deadline 1500)`);
  s.ws.close();
});

test('the 6th socket for one broadcaster is refused (4429)', async () => {
  const socks = [];
  for (let i = 0; i < 5; i++) socks.push(await boundSocket(st, 'A', tokA, { ip: `10.1.3.${i}` }));
  const s6 = openSocket(st, 1001, { ip: '10.1.3.9' });
  await s6.opened; s6.send({ type: 'auth', token: tokA });
  assert.equal((await s6.closed).code, 4429);
  for (const s of socks) s.ws.close();
  await sleep(300);
});

test('M2: at most MAX_PENDING_PER_IP pending sockets per IP (the next upgrade is refused)', async (t) => {
  const p1 = openSocket(st, 3003, { ip: '10.2.0.1' }); await p1.opened;
  const p2 = openSocket(st, 3003, { ip: '10.2.0.1' }); await p2.opened;
  const p3 = openSocket(st, 3003, { ip: '10.2.0.1' });
  const ok3 = await p3.opened.then(() => true, () => false);
  assert.equal(ok3, false, 'third pending socket from the same IP refused');
  const other = openSocket(st, 3003, { ip: '10.2.0.2' });
  assert.equal(await other.opened.then(() => true, () => false), true, 'another IP still gets a slot');
  for (const s of [p1, p2, other]) s.ws.close();
  t.diagnostic('CF-Connecting-IP is passed through by Miniflare, so per-IP keys work locally');
  await sleep(300);
});

test('M2: a full pending pool evicts the oldest pending socket; the real broadcaster still gets in and evicts other IPs', async () => {
  const attackers = [];
  for (const ip of ['10.3.0.1', '10.3.0.1', '10.3.0.2', '10.3.0.2']) { const s = openSocket(st, 1001, { ip }); await s.opened; attackers.push(s); await sleep(20); }
  // pool (4) is full: a new connect evicts the oldest instead of being refused
  const real = openSocket(st, 1001, { ip: '10.3.0.9' });
  await real.opened;
  // (Miniflare delivers close frames to the client late, so the err message is what we wait for.)
  await attackers[0].waitFor((m) => m.t === 'err' && m.code === 'evicted');
  real.send({ type: 'auth', token: tokA });
  await real.waitFor((m) => m.t === 'hello');
  // binding with a half-full pool closes the other IPs' pending sockets
  for (const s of attackers.slice(1)) await s.waitFor((m) => m.t === 'err' && m.code === 'evicted');
  real.ws.close();
  await sleep(300);
});

test('M4: a bound socket is closed at token expiry (4440), never later', async () => {
  st.mock.configure({ expiresIn: 3 });
  const short = st.mock.mintToken('A').access_token;
  st.mock.configure({ expiresIn: 3600 });
  const s = await boundSocket(st, 'A', short, { ip: '10.4.0.1' });
  const hello = s.msgs.find((m) => m.t === 'hello');
  assert.ok(hello.xp - Date.now() <= 3500, 'expiry comes from the token');
  const t0 = Date.now();
  await s.waitFor((m) => m.t === 'err' && m.code === 'token_expired', 8000);
  assert.ok(Date.now() - t0 < 5000);
  // after expiry no more events are delivered
  await st.hook({ broadcaster: 'A', content: 'after expiry' });
  await sleep(200);
  assert.ok(!s.chats().some((m) => m.c === 'after expiry'));
  s.ws.close();
});

test('M4: the ChatQ client refreshes and reconnects with a fresh token after expiry', async () => {
  const { KickRelay } = load(['kick-relay-client.js']);
  const origin = st.origin;
  class OriginWS extends WebSocket { constructor(url, p) { super(url, { protocols: p, headers: { origin, 'cf-connecting-ip': '10.4.1.1' } }); } }
  const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  const loc = { search: '', pathname: '/index.html' };
  const c = KickRelay.create({
    workerUrl: st.url, mode: 'proxy', allowTestHosts: true, location: loc, navigate() {}, history: { replaceState() {} },
    storageImpl: mem(), sessionStorageImpl: mem(), WebSocket: OriginWS, backoffBaseMs: 100, refreshSkewMs: 0,
    fetch: (url, init = {}) => fetch(url, { ...init, headers: { ...(init.headers || {}), origin, 'cf-connecting-ip': '10.4.1.1' } }),
  });
  st.mock.configure({ expiresIn: 4 });
  const url = await c.signIn({ redirect: false });
  const r = await fetch(url, { redirect: 'manual' });
  loc.search = new URL(r.headers.get('location')).search;
  assert.ok(await c.handleRedirect());
  st.mock.configure({ expiresIn: 3600 }); // the refreshed token lives long
  const seen = [];
  c.on('chat', (e) => seen.push(e.text));
  await c.connect('streamer-a');
  const end = Date.now() + 12000;
  while (Date.now() < end && c.stats.hellos < 2) await sleep(100);
  assert.equal(c.stats.hellos, 2, 'reconnected after expiry');
  assert.ok(c.stats.refreshes >= 1, 'refreshed first');
  await st.hook({ broadcaster: 'A', content: 'still flowing' });
  const end2 = Date.now() + 4000;
  while (Date.now() < end2 && !seen.includes('still flowing')) await sleep(50);
  assert.ok(seen.includes('still flowing'));
  await c.disconnect();
});

test('no token material in Durable Object storage files or in any Worker/Miniflare log line', async () => {
  await sleep(300);
  const secrets = tokenMaterial(st);
  assert.ok(secrets.length > 5);
  const files = readAllFiles(st.persistDir);
  for (const f of files) for (const sec of secrets) assert.ok(!f.buf.includes(Buffer.from(sec)), `${sec.slice(0, 10)}... found in ${f.path}`);
  for (const line of st.logs) for (const sec of secrets) assert.ok(!line.includes(sec), 'token in a log line');
});
