// Review fix M5: webhook signature verification (the file the draft claimed but never delivered).
// Signed string `id.timestamp.rawbody`, RSASSA-PKCS1-v1_5 / SHA-256, base64; the public key comes
// from the mock's /public/v1/public-key (JSON envelope). Runs the real webhook handler in Node.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { nodeStack, BASE } from '../helpers/node-env.mjs';
import worker from '../../src/index.js';
import { signedString, verifyKickSignature, importKickPublicKey, extractPem } from '../../src/kick.js';

let st;
const keyFetches = () => st.mock.count('/public/v1/public-key');
before(async () => {
  st = await nodeStack({ RL_WEBHOOK_BAD_PER_MIN: 100000, PUBLIC_KEY_REFETCH_MIN_SECONDS: 2 });
});
after(() => st.stop());

test('signed string format is id.timestamp.rawbody', () => {
  assert.equal(signedString('m1', '2026-11-28T00:00:00Z', '{"a":1}'), 'm1.2026-11-28T00:00:00Z.{"a":1}');
});

test('valid signature is accepted and the compact event is forwarded to that broadcaster', async () => {
  const r = await st.hook({ broadcaster: 'A', content: '!q song' });
  assert.equal(r.status, 200);
  const f = st.hub.forwarded.at(-1);
  assert.equal(f.id, 'b:1001');
  assert.equal(f.body.ev.c, '!q song');
  assert.equal(f.body.mid, r.messageId);
});

test('tampered body is rejected (401) and not forwarded', async () => {
  const n = st.hub.forwarded.length;
  assert.equal((await st.hook({ tamper: 'body' })).status, 401);
  assert.equal(st.hub.forwarded.length, n);
});

test('tampered id or timestamp is rejected (401)', async () => {
  assert.equal((await st.hook({ tamper: 'id' })).status, 401);
  assert.equal((await st.hook({ tamper: 'timestamp' })).status, 401);
});

test('re-serialised body is rejected: the signature covers the exact raw bytes', async () => {
  const payload = st.mock.buildChatPayload({ content: '!q x', users: st.mock.state.users });
  const signedRaw = JSON.stringify(payload, null, 2);
  const sentRaw = JSON.stringify(JSON.parse(signedRaw)); // same JSON value, different bytes
  const ts = new Date().toISOString();
  const sig = st.mock.sign(payload.message_id, ts, signedRaw);
  const res = await worker.fetch(new Request(`${BASE}/webhook`, { method: 'POST', body: sentRaw, headers: { 'content-type': 'application/json', 'Kick-Event-Message-Id': payload.message_id, 'Kick-Event-Message-Timestamp': ts, 'Kick-Event-Signature': sig } }), st.env);
  assert.equal(res.status, 401);
  // and the original bytes verify
  const ok = await worker.fetch(new Request(`${BASE}/webhook`, { method: 'POST', body: signedRaw, headers: { 'content-type': 'application/json', 'Kick-Event-Message-Id': payload.message_id, 'Kick-Event-Message-Timestamp': ts, 'Kick-Event-Signature': sig } }), st.env);
  assert.equal(ok.status, 200);
});

test('wrong key (a key Kick never published) is rejected (401)', async () => {
  assert.equal((await st.hook({ signWith: 'other' })).status, 401);
});

test('replayed message id is rejected (409)', async () => {
  const first = await st.hook({ content: 'once' });
  assert.equal(first.status, 200);
  const again = await st.hook({ content: 'once', messageId: first.messageId });
  assert.equal(again.status, 409);
});

test('stale and future timestamps are rejected (400) before any crypto', async () => {
  const k = keyFetches();
  assert.equal((await st.hook({ stale: true })).status, 400);
  assert.equal((await st.hook({ future: true })).status, 400);
  assert.equal((await st.hook({ timestampFormat: 'epoch', stale: true })).status, 400);
  assert.equal(keyFetches(), k);
});

test('epoch-seconds timestamps are accepted', async () => {
  assert.equal((await st.hook({ timestampFormat: 'epoch' })).status, 200);
});

test('missing signature headers are rejected (400)', async () => {
  for (const h of ['Kick-Event-Message-Id', 'Kick-Event-Message-Timestamp', 'Kick-Event-Signature']) {
    assert.equal((await st.hook({ omitHeaders: [h] })).status, 400, h);
  }
});

test('rotated key: verification fails with the cached key, ONE refetch, then success', async () => {
  await new Promise((r) => setTimeout(r, 2100)); // past the refetch rate limit (2 s in this test)
  st.mock.rotateKey();
  const before = keyFetches();
  const r = await st.hook({ content: 'after rotation' });
  assert.equal(r.status, 200);
  assert.equal(keyFetches() - before, 1, 'exactly one refetch');
});

test('a flood of bad signatures cannot make the relay hammer the public-key endpoint', async () => {
  const before = keyFetches();
  for (let i = 0; i < 25; i++) assert.equal((await st.hook({ signWith: 'other' })).status, 401);
  assert.ok(keyFetches() - before <= 1, `refetches during flood: ${keyFetches() - before}`);
});

test('PEM is accepted raw or in a JSON envelope; verify rejects a non-base64 signature', async () => {
  const pem = st.mock.state.key.publicKey.export({ type: 'spki', format: 'pem' });
  assert.ok(extractPem(pem));
  assert.ok(extractPem(JSON.stringify({ data: { public_key: pem } })));
  assert.equal(extractPem('{"data":{}}'), null);
  const key = await importKickPublicKey(pem);
  assert.equal(await verifyKickSignature(key, 'a', 'b', 'c', '!!!not-base64!!!'), false);
});
