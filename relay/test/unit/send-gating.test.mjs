// Send gating on the relay: SEND_ENABLED (review fix L2) AND the token's chat:write scope.
// (The third gate, ChatQ's "Reply in chat" switch, is tested in app/test and the browser test.)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { nodeStack } from '../helpers/node-env.mjs';

const stacks = [];
after(async () => { for (const s of stacks) await s.stop(); });
const SEND_SCOPE = 'user:read channel:read events:subscribe chat:write';

test('SEND_ENABLED unset (the default): /send is refused before any token check or Kick call', async () => {
  const st = await nodeStack({ SEND_ENABLED: undefined }); stacks.push(st);
  const tok = st.mock.mintToken('A', SEND_SCOPE).access_token;
  const r = await st.post('/send', { content: 'hi' }, { headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'send_disabled');
  assert.equal(st.mock.requests.length, 0, 'no request reached Kick');
  assert.equal(st.mock.state.sent.length, 0);
  const cfg = await (await st.call('/config')).json();
  assert.equal(cfg.send_enabled, false);
});

test('SEND_ENABLED="0" and other values also mean off', async () => {
  for (const val of ['0', 'false', 'yes', '']) {
    const st = await nodeStack({ SEND_ENABLED: val }); stacks.push(st);
    const tok = st.mock.mintToken('A', SEND_SCOPE).access_token;
    assert.equal((await st.post('/send', { content: 'hi' }, { headers: { authorization: `Bearer ${tok}` } })).status, 403, val);
  }
});

test('SEND_ENABLED=1 but the token lacks chat:write: 403 missing_scope, nothing sent', async () => {
  const st = await nodeStack({ SEND_ENABLED: '1' }); stacks.push(st);
  const tok = st.mock.mintToken('A').access_token;
  const r = await st.post('/send', { content: 'hi' }, { headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'missing_scope');
  assert.equal(st.mock.state.sent.length, 0);
});

test('both gates open: sent once, type "user", to the token owner\'s own channel even if asked otherwise', async () => {
  const st = await nodeStack({ SEND_ENABLED: '1' }); stacks.push(st);
  assert.equal((await (await st.call('/config')).json()).send_enabled, true);
  const tok = st.mock.mintToken('A', SEND_SCOPE).access_token;
  const r = await st.post('/send', { content: '@viewer you are #1', broadcaster_user_id: 2002, type: 'bot' }, { headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r.status, 200);
  assert.equal(st.mock.state.sent.length, 1);
  const s = st.mock.state.sent[0];
  assert.equal(s.type, 'user');
  assert.equal(s.broadcaster_user_id, 1001);
  assert.equal(s.content, '@viewer you are #1');
});

test('content limits: empty and >500 characters refused; Kick 429 passed through with Retry-After', async () => {
  const st = await nodeStack({ SEND_ENABLED: '1' }); stacks.push(st);
  const tok = st.mock.mintToken('A', SEND_SCOPE).access_token;
  const h = { headers: { authorization: `Bearer ${tok}` } };
  assert.equal((await st.post('/send', { content: '   ' }, h)).status, 400);
  assert.equal((await st.post('/send', { content: 'x'.repeat(501) }, h)).status, 400);
  st.mock.configure({ chat429: true });
  const r = await st.post('/send', { content: 'hi' }, h);
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '7');
});
