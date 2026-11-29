// The browser "Sign in with Kick" client (app/src/kick-relay-client.js) with a fake relay:
// PKCE, state checks, session bound to the relay origin, pinned sign-in host, local send gating.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load } from './helpers/load.mjs';

const { KickRelay } = load(['kick-relay-client.js']);
const RELAY = 'https://relay.example.invalid';

function mem() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
}
function fakeRelay({ cfg = {}, scope = 'user:read channel:read events:subscribe', calls = [] } = {}) {
  return async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, init });
    const body = init.body ? JSON.parse(init.body) : null;
    const j = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/config') return j(200, { v: 1, client_id: 'cid', redirect_uri: 'https://chatq.example.invalid/index.html', scopes: { default: ['user:read', 'channel:read', 'events:subscribe'], send: 'chat:write' }, subscribe_mode: 'proxy', send_enabled: false, id_base: 'https://id.kick.com', api_base: 'https://api.kick.com', ...cfg });
    if (u.pathname === '/auth/exchange') return body.code === 'good' ? j(200, { access_token: 'AT_aaaaaaaa', refresh_token: 'RT_bbbbbbbb', expires_in: 3600, scope }) : j(400, { error: 'invalid_grant' });
    if (u.pathname === '/me') return j(200, { id: 1001, name: 'streamer_a', slug: 'streamer-a', scopes: scope.split(' ') });
    if (u.pathname === '/send') return j(200, { ok: true, message_id: 'm1' });
    return j(404, {});
  };
}
function client(o = {}) {
  const loc = { search: '', pathname: '/index.html' };
  const navs = [];
  const c = KickRelay.create({ workerUrl: o.relay || RELAY, mode: 'proxy', fetch: o.fetch || fakeRelay(o), location: loc, navigate: (u) => navs.push(u), history: { replaceState() {} }, storageImpl: o.store || mem(), sessionStorageImpl: o.sess || mem(), allowTestHosts: o.allowTestHosts });
  c._loc = loc; c._navs = navs;
  return c;
}
async function signIn(c, code = 'good') {
  const url = new URL(await c.signIn({ redirect: false }));
  c._loc.search = `?code=${code}&state=${url.searchParams.get('state')}`;
  return c.handleRedirect();
}

test('PKCE S256: RFC 7636 Appendix B vector', async () => {
  assert.equal(await KickRelay.pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('authorize URL: Kick host, S256 challenge of the stored verifier, state, default scopes only', async () => {
  const sess = mem();
  const c = client({ sess });
  const url = new URL(await c.signIn({ redirect: false }));
  assert.equal(url.origin, 'https://id.kick.com');
  assert.equal(url.pathname, '/oauth/authorize');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'user:read channel:read events:subscribe');
  const pk = JSON.parse([...sess._m.values()][0]);
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(pk.v).digest('base64url'));
  assert.equal(url.searchParams.get('state'), pk.s);
  assert.ok(pk.v.length >= 43 && pk.s.length >= 16);
});

test('state mismatch is rejected and nothing is exchanged', async () => {
  const calls = [];
  const c = client({ calls });
  await c.signIn({ redirect: false });
  c._loc.search = '?code=good&state=forged';
  assert.equal(await c.handleRedirect(), null);
  assert.ok(!calls.some((x) => x.path === '/auth/exchange'));
  assert.equal(c.session(), null);
});

test('the verifier and state are single use (deleted after the round trip)', async () => {
  const sess = mem();
  const c = client({ sess });
  const s1 = await signIn(c);
  assert.equal(s1.user.slug, 'streamer-a');
  assert.equal(sess._m.size, 0);
});

test('a relay pointing sign-in at another host is refused (pinned to id.kick.com)', async () => {
  const c = client({ cfg: { id_base: 'https://id.kick.evil.example' } });
  await assert.rejects(c.signIn({ redirect: false }), (e) => e.code === 'bad_config');
  const t = client({ cfg: { id_base: 'http://127.0.0.1:9999' } });
  await assert.rejects(t.signIn({ redirect: false }), (e) => e.code === 'bad_config');
  const ok = client({ cfg: { id_base: 'http://127.0.0.1:9999' }, allowTestHosts: true });
  assert.ok((await ok.signIn({ redirect: false })).startsWith('http://127.0.0.1:9999/oauth/authorize'));
});

test('a session is bound to the relay that created it', async () => {
  const store = mem();
  const a = client({ store });
  await signIn(a);
  assert.ok(a.session());
  const calls = [];
  const b = client({ store, relay: 'https://other-relay.example.invalid', calls });
  assert.equal(b.session(), null, 'another relay never sees this session');
  await assert.rejects(b.connect('streamer-a'), (e) => e.code === 'signedout');
  assert.ok(!calls.some((x) => (x.init.headers || {}).authorization), 'no token was sent to the other relay');
});

test('send gating (client side): switch off -> sending_disabled; chat:write and relay send_enabled are both required', async () => {
  const c1 = client();
  await signIn(c1);
  await assert.rejects(c1.send('hi'), (e) => e.code === 'sending_disabled');
  assert.equal((await c1.canSend()).reason, 'missing_scope');

  const c2 = client({ scope: 'user:read channel:read events:subscribe chat:write' });
  await signIn(c2);
  assert.equal((await c2.canSend()).reason, 'relay_send_disabled');

  const c3 = client({ scope: 'user:read channel:read events:subscribe chat:write', cfg: { send_enabled: true } });
  await signIn(c3);
  assert.equal((await c3.canSend()).reason, 'not_allowed', 'the user switch is still off');
  await c3.setAllowSending(true);
  assert.equal((await c3.canSend()).ok, true);
  assert.equal((await c3.send('hello')).messageId, 'm1');
  await assert.rejects(c3.send('x'.repeat(501)), (e) => e.code === 'too_long');
});

test('allowing replies without chat:write starts a new consent that adds chat:write', async () => {
  const c = client();
  await signIn(c);
  const r = await c.setAllowSending(true, { redirect: false });
  assert.equal(r.needsConsent, true);
  assert.equal(new URL(r.url).searchParams.get('scope'), 'user:read channel:read events:subscribe chat:write');
});

test('normalized chat event: exact shape, badges from the wire', () => {
  const n = KickRelay.normalizeChat({ t: 'chat', id: 'x1', ts: 5, u: { id: 7, name: 'v' }, c: 'hi', b: { sub: 3, mod: true, gift: false, bc: false } }, 1001);
  assert.deepEqual(JSON.parse(JSON.stringify(n.badges)), { subscriber: true, subMonths: 3, moderator: true, broadcaster: false });
  const b = KickRelay.normalizeChat({ id: 'x2', u: { id: 1001, name: 's' }, c: '', b: {} }, 1001);
  assert.equal(b.badges.broadcaster, true);
});
