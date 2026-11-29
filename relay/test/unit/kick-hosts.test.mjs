// Review fix L1: outbound Kick calls are pinned to id.kick.com / api.kick.com.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kickBase, kickUrl } from '../../src/kick.js';
import { nodeStack } from '../helpers/node-env.mjs';

test('defaults are the real Kick hosts', () => {
  assert.equal(kickBase({}, 'id'), 'https://id.kick.com');
  assert.equal(kickBase({}, 'api'), 'https://api.kick.com');
  assert.equal(kickBase({ KICK_ID_BASE: 'https://id.kick.com/' }, 'id'), 'https://id.kick.com');
});

test('any other base is refused unless KICK_TEST_HOSTS=1 and it is loopback', () => {
  const bad = ['https://evil.example', 'https://id.kick.com.evil.example', 'https://user:pw@id.kick.com', 'http://id.kick.com', 'http://127.0.0.1:1', 'not a url', 'https://api.kick.com'];
  for (const b of bad) assert.throws(() => kickBase({ KICK_ID_BASE: b }, 'id'), /bad_kick_base/, b);
  assert.throws(() => kickBase({ KICK_ID_BASE: 'https://evil.example', KICK_TEST_HOSTS: '1' }, 'id'), /bad_kick_base/);
  assert.equal(kickBase({ KICK_ID_BASE: 'http://127.0.0.1:9', KICK_TEST_HOSTS: '1' }, 'id'), 'http://127.0.0.1:9');
  assert.throws(() => kickUrl({}, 'id', 'nope'), /bad_kick_path/);
});

test('a mis-set KICK_ID_BASE never sends the client secret anywhere', async () => {
  const st = await nodeStack({ KICK_ID_BASE: 'https://attacker.example', KICK_TEST_HOSTS: undefined });
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push(String(url)); return real(url, init); };
  try {
    const r = await st.post('/auth/exchange', { code: 'abcdef', code_verifier: 'v'.repeat(43) });
    assert.ok(r.status >= 500);
    assert.deepEqual(seen, [], 'no outbound request at all');
    const body = await r.text();
    assert.ok(!body.includes(st.clientSecret));
    const cfg = await st.call('/config');
    assert.equal(cfg.status, 500);
  } finally {
    globalThis.fetch = real;
    await st.stop();
  }
});
