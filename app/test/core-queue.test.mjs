// Queue logic (Core) and the v3 settings rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/load.mjs';

const { ChatQueueCore: Core } = load(['replies.js', 'core.js']);
const S0 = (o = {}) => Core.sanitizeSettings(o);
const j = (x) => JSON.parse(JSON.stringify(x)); // values from the VM realm

test('join adds in order; positions follow open entries', () => {
  const q = Core.sanitizeQueue(null); const s = S0();
  for (const u of ['ann', 'bob', 'cat']) assert.equal(Core.addEntry(q, s, { user: u, text: 'x', msgId: 'kick:' + u }, 1).action, 'added');
  assert.deepEqual(j(Core.openEntries(q).map((e) => e.user)), ['ann', 'bob', 'cat']);
  Core.markDone(q, Core.openEntries(q)[0].id, 2);
  assert.deepEqual(j(Core.openEntries(q).map((e) => e.user)), ['bob', 'cat']);
});

test('same viewer again keeps the place (unchanged / updated); same message id is a duplicate', () => {
  const q = Core.sanitizeQueue(null); const s = S0();
  Core.addEntry(q, s, { user: 'Ann', text: 'song', msgId: 'kick:1' }, 1);
  assert.equal(Core.addEntry(q, s, { user: 'ann', text: '', msgId: 'kick:2' }, 2).action, 'unchanged');
  assert.equal(Core.addEntry(q, s, { user: 'ANN', text: 'other', msgId: 'kick:3' }, 3).action, 'updated');
  assert.equal(Core.addEntry(q, s, { user: 'ann', text: 'x', msgId: 'kick:3' }, 4).reason, 'duplicate');
  assert.equal(Core.openEntries(q).length, 1);
});

test('closed queue refuses chat joins (manual still allowed); full queue refuses', () => {
  const q = Core.sanitizeQueue(null);
  assert.equal(Core.addEntry(q, S0({ open: false }), { user: 'a' }, 1).reason, 'closed');
  assert.equal(Core.addEntry(q, S0({ open: false }), { user: 'a', manual: true }, 1).action, 'added');
  const s = S0({ maxEntries: 1 });
  assert.equal(Core.addEntry(q, s, { user: 'b' }, 1).reason, 'full');
});

test('matchCommand: join command only at the start, case-insensitive', () => {
  assert.equal(Core.matchCommand('!q song', '!q'), 'song');
  assert.equal(Core.matchCommand('!Q', '!q'), '');
  assert.equal(Core.matchCommand('hey !q', '!q'), null);
  assert.equal(Core.matchCommand('!queue', '!q'), null);
  assert.equal(Core.matchCommand('!pos', '!pos'), '');
});

test('v3 settings: replies OFF by default, only boolean true turns them on; relay URL is an origin', () => {
  assert.equal(S0().replies, false);
  assert.equal(S0({ replies: 1 }).replies, false);
  assert.equal(S0({ replies: true }).replies, true);
  assert.equal(S0().chatSource, 'pusher');
  assert.equal(S0({ chatSource: 'relay' }).chatSource, 'relay');
  assert.equal(S0({ chatSource: 'evil' }).chatSource, 'pusher');
  assert.equal(S0({ relayUrl: 'https://relay.example/' }).relayUrl, 'https://relay.example');
  assert.equal(S0({ relayUrl: 'http://relay.example' }).relayUrl, '');
  assert.equal(S0({ relayUrl: 'http://127.0.0.1:8801' }).relayUrl, 'http://127.0.0.1:8801');
  assert.equal(S0({ relayUrl: 'javascript:alert(1)' }).relayUrl, '');
});

test('v3 settings: templates are sanitised (one line, no leading command character)', () => {
  const t = S0({ replyTpl: { joined: '/ban {user}\nline2', pos: '!!{user} #{pos}' } }).replyTpl;
  assert.equal(t.joined, 'ban {user} line2');
  assert.equal(t.pos, '{user} #{pos}');
  assert.equal(t.winner, 'Winner: @{user}');
});
