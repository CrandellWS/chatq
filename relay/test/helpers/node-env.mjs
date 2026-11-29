// Runs the relay Worker's fetch handler directly in Node (Node 22 has fetch,
// Request, Response and WebCrypto), against the mock Kick. The Hub Durable
// Object is replaced by a recording stub; the real Hub is tested under Miniflare.
import { startMockKick } from '../../../mock-kick/mock-kick.js';
import worker from '../../src/index.js';

export const ORIGIN = 'https://chatq.example.invalid';
export const BASE = 'https://relay.test';

export function fakeHub(opts = {}) {
  const forwarded = [];
  return {
    forwarded,
    bound: opts.bound ?? 0,
    idFromName: (n) => n,
    get(id) {
      const hub = this;
      return {
        async fetch(url, init = {}) {
          const u = new URL(typeof url === 'string' ? url : url.url);
          if (u.pathname === '/count') return Response.json({ bound: hub.bound });
          if (u.pathname === '/event') { forwarded.push({ id, body: JSON.parse(init.body) }); return Response.json({ delivered: 1 }); }
          return new Response(null, { status: 404 });
        },
      };
    },
  };
}

export async function nodeStack(vars = {}, mockOpts = {}) {
  const clientId = 'test-client-id';
  const clientSecret = `test-secret-${Math.random().toString(36).slice(2)}`;
  const mock = await startMockKick({ clients: { [clientId]: { secret: clientSecret, redirectUris: [`${ORIGIN}/index.html`] } }, ...mockOpts });
  const hub = fakeHub();
  const env = {
    KICK_CLIENT_ID: clientId, KICK_CLIENT_SECRET: clientSecret, REDIRECT_URI: `${ORIGIN}/index.html`, ALLOWED_ORIGINS: ORIGIN,
    KICK_ID_BASE: mock.url, KICK_API_BASE: mock.url, KICK_TEST_HOSTS: '1', SUBSCRIBE_MODE: 'proxy', HUB: hub, ...vars,
  };
  const call = (path, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (!init.noOrigin && !headers.has('origin')) headers.set('origin', ORIGIN);
    if (init.ip) headers.set('cf-connecting-ip', init.ip);
    return worker.fetch(new Request(BASE + path, { method: init.method || 'GET', headers, body: init.body }), env);
  };
  const post = (path, obj, init = {}) => call(path, { ...init, method: 'POST', body: JSON.stringify(obj ?? {}), headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
  const hook = (opts = {}) => mock.sendWebhook(`${BASE}/webhook`, { ...opts, fetchImpl: (url, init) => {
    const h = new Headers(init.headers);
    if (opts.ip) h.set('cf-connecting-ip', opts.ip);
    return worker.fetch(new Request(url, { ...init, headers: h }), env);
  } });
  return { mock, env, hub, call, post, hook, clientId, clientSecret, stop: () => mock.stop() };
}
