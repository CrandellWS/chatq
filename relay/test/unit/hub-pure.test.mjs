// Hub helpers that need no runtime: the attachment shape and the bound-socket expiry rule (M4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAttachment, boundExpiry } from '../../src/hub.js';

test('attachments only ever hold state, ids, times, nonce, ip tag (pending only), expiry, prefix', () => {
  const p = makeAttachment({ s: 'p', w: 5, ct: 1, n: 'x', ip: 'tag', bid: 9, xp: 3, fp: '!q', token: 'SECRET' });
  assert.deepEqual(Object.keys(p).sort(), ['ct', 'ip', 'n', 's', 'w']);
  const b = makeAttachment({ s: 'b', bid: 5, ct: 1, n: 'x', ip: 'tag', xp: 3, fp: '!q', token: 'SECRET' });
  assert.deepEqual(Object.keys(b).sort(), ['bid', 'ct', 'fp', 'n', 's', 'xp']);
  assert.ok(!JSON.stringify([p, b]).includes('SECRET'));
});

test('bound expiry: token expiry from introspect, capped at BOUND_MAX_SECONDS', () => {
  assert.equal(boundExpiry(1000, 10, 3600), 11000);
  assert.equal(boundExpiry(1000, 99999, 60), 61000);
  assert.equal(boundExpiry(1000, null, 60), 61000);
  assert.equal(boundExpiry(1000, 0, 60), 1000);
});
