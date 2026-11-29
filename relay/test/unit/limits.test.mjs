// Per-IP limits (review fix M1), webhook throttle (M3), size/type/origin checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { nodeStack, ORIGIN } from '../helpers/node-env.mjs';

let st;
before(async () => { st = await nodeStack({ RL_API_PER_MIN: 3, RL_AUTH_PER_MIN: 2, RL_WEBHOOK_BAD_PER_MIN: 3 }); });
after(() => st.stop());

for (const [i, path] of ['/me', '/subscribe', '/unsubscribe', '/send'].entries()) {
  test(`M1: ${path} is per-IP limited (429 before any Kick call)`, async () => {
    const ip = `10.0.0.${i + 1}`;
    const tok = st.mock.mintToken('A', 'user:read channel:read events:subscribe chat:write').access_token;
    const kickCalls = () => st.mock.requests.length;
    const statuses = [];
    for (let n = 0; n < 3; n++) {
      const r = path === '/me' ? await st.call(path, { ip, headers: { authorization: `Bearer ${tok}` } }) : await st.post(path, {}, { ip, headers: { authorization: `Bearer ${tok}` } });
      statuses.push(r.status);
    }
    const before = kickCalls();
    const r = path === '/me' ? await st.call(path, { ip, headers: { authorization: `Bearer ${tok}` } }) : await st.post(path, {}, { ip, headers: { authorization: `Bearer ${tok}` } });
    assert.equal(r.status, 429, `statuses before: ${statuses}`);
    assert.ok(r.headers.get('retry-after'));
    assert.equal(kickCalls(), before, 'no Kick call for a limited request');
  });
}

test('M1: auth routes keep their own per-IP limit', async () => {
  const ip = '10.0.1.1';
  for (let n = 0; n < 2; n++) assert.notEqual((await st.post('/auth/refresh', { refresh_token: 'x'.repeat(20) }, { ip })).status, 429);
  assert.equal((await st.post('/auth/refresh', { refresh_token: 'x'.repeat(20) }, { ip })).status, 429);
});

test('M3: webhook requests that fail checks use up the IP\'s budget; then 429 before any work', async () => {
  const ip = '10.0.2.1';
  for (let n = 0; n < 3; n++) assert.equal((await st.hook({ ip, omitHeaders: ['Kick-Event-Signature'] })).status, 400);
  const keys = st.mock.count('/public/v1/public-key');
  const r = await st.hook({ ip }); // even a valid one is refused while the IP is over budget
  assert.equal(r.status, 429);
  assert.equal(st.mock.count('/public/v1/public-key'), keys, 'no crypto/key work');
  assert.equal((await st.hook({ ip: '10.0.2.2' })).status, 200, 'other IPs unaffected');
});

test('M3: valid deliveries do not use up the budget', async () => {
  for (let n = 0; n < 6; n++) assert.equal((await st.hook({ ip: '10.0.3.1' })).status, 200);
});

test('origin allow-list: missing or foreign Origin is refused; no wildcard CORS', async () => {
  assert.equal((await st.post('/auth/exchange', {}, { noOrigin: true, ip: '10.0.4.1' })).status, 403);
  const r = await st.post('/auth/exchange', {}, { headers: { origin: 'https://evil.example' }, ip: '10.0.4.2' });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const ok = await st.call('/config', { ip: '10.0.4.3' });
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
});

test('body cap (413) and JSON content type (415); unknown routes 404 empty', async () => {
  const big = await st.call('/auth/exchange', { method: 'POST', ip: '10.0.5.1', body: JSON.stringify({ code: 'x'.repeat(5000) }), headers: { 'content-type': 'application/json' } });
  assert.equal(big.status, 413);
  const ct = await st.call('/auth/exchange', { method: 'POST', ip: '10.0.5.2', body: 'code=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(ct.status, 415);
  const nf = await st.call('/admin', { ip: '10.0.5.3' });
  assert.equal(nf.status, 404);
  assert.equal(await nf.text(), '');
});

test('every response carries no-store / nosniff / no-referrer', async () => {
  const r = await st.call('/config', { ip: '10.0.6.1' });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
});
