// Reply logic: templates, neutralising viewer text, limits, rate limiting, coalescing, self-guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/load.mjs';

const { ChatQReplies: R } = load(['replies.js']);
const M = R.MARKER;
const plain = (s) => (s == null ? s : s.split(M).join(''));

test('templates: placeholders {user} {pos} {count} {text}; unknown ones stay', () => {
  assert.equal(plain(R.render("@{user} you're #{pos} of {count}: {text} {cmd}", { user: 'ann', pos: 3, count: 9, text: 'song' })), "@ann you're #3 of 9: song {cmd}");
  assert.equal(plain(R.render(R.DEFAULT_TEMPLATES.joined, { user: 'bob', pos: 1 })), "@bob you're #1 in the queue");
  assert.equal(R.render('', { user: 'x' }), null);
});

test('command injection: echoed viewer text can never start a command', () => {
  const evil = ['/ban streamer', '!q', ' !!  /timeout x', '\\\\/mod me', '.ban x', '\n/ban x', '​/ban x', '@everyone /ban'];
  for (const t of evil) {
    const out = plain(R.render('{text}', { text: t }));
    assert.ok(out === null || !/^[!/\\.]/.test(out), `${JSON.stringify(t)} -> ${JSON.stringify(out)}`);
    assert.ok(out === null || !out.includes('@'), 'no mentions through echoed text');
  }
  // user names too
  assert.equal(plain(R.render('{user}', { user: '/ban' })), 'ban');
  assert.equal(R.neutralizeUser('!!a b<c>'), 'abc');
});

test('final message: one line, max 500 chars including the marker, never starts with ! or /', () => {
  const long = R.render('{text} {text} {text} {text} {text}', { text: 'x'.repeat(200) });
  assert.ok(Array.from(long).length <= 500);
  assert.ok(long.endsWith(M));
  assert.ok(!/[\r\n]/.test(R.render('a\r\nb {text}', { text: 'c\nd' })));
  assert.equal(plain(R.finalize('  !/ hello')), 'hello');
  assert.equal(R.finalize('!!!'), null);
  // a template typed with a leading command is cleaned too
  assert.equal(plain(R.render('/me {user}', { user: 'ann' })), 'me ann');
});

test('multiple winners: each name neutralised, joined with ", @"', () => {
  assert.equal(plain(R.render('Winner: @{user}', { users: ['ann', '/bob', 'c d'] })), 'Winner: @ann, @bob, @cd');
});

function fakeClock() {
  let t = 1000000;
  const timers = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    async advance(ms) {
      const end = t + ms;
      const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
      await settle();
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift(); t = next.at; next.fn();
        await settle();
      }
      t = end;
      await settle();
    },
  };
}
const flush = () => new Promise((r) => setImmediate(r));

function makeOutbox(clock, extra = {}) {
  const sent = [];
  const positions = extra.positions || {};
  const ob = R.createOutbox({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    send: extra.send || (async (text) => { sent.push({ at: clock.now(), text: plain(text) }); return { messageId: 'm' + sent.length }; }),
    resolve: (it) => (positions[it.user] ? { pos: positions[it.user], count: Object.keys(positions).length } : null),
    ...extra.opts,
  });
  return { ob, sent, positions };
}

test('rate limit: burst 5, then at most 1 per 2 s', async () => {
  const c = fakeClock();
  const { ob, sent } = makeOutbox(c);
  for (let i = 0; i < 8; i++) ob.push({ kind: 'picked', user: 'u' + i });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sent.length, 5, 'burst of 5');
  await c.advance(1999);
  assert.equal(sent.length, 5);
  await c.advance(1);
  assert.equal(sent.length, 6);
  await c.advance(4000);
  assert.equal(sent.length, 8);
  for (let i = 1; i < sent.length - 5; i++) assert.ok(sent[5 + i].at - sent[4 + i].at >= 2000);
});

test('queue cap 20: oldest dropped', async () => {
  const c = fakeClock();
  let release;
  const gate = new Promise((r) => { release = r; });
  const sent = [];
  const { ob } = makeOutbox(c, { send: async (t) => { await gate; sent.push(plain(t)); return {}; } });
  for (let i = 0; i < 30; i++) ob.push({ kind: 'picked', user: 'u' + i });
  await flush();
  // u0 is in flight; 29 queued -> capped to 20 (u10..u29)
  assert.equal(ob.size, 20);
  assert.equal(ob.stats.dropped, 9);
  release();
  await c.advance(60000);
  assert.equal(sent[0], "@u0 you're up!");
  assert.equal(sent[1], "@u10 you're up!");
  assert.equal(sent.length, 21);
});

test('coalescing: one position reply per viewer; several viewers combined into one message', async () => {
  const c = fakeClock();
  const positions = { ann: 1, bob: 2, cat: 3 };
  const { ob, sent } = makeOutbox(c, { positions, opts: { burst: 1 } });
  ob.push({ kind: 'picked', user: 'zed' }); // takes the only token
  ob.push({ kind: 'joined', user: 'ann' });
  ob.push({ kind: 'already', user: 'ann' }); // replaces ann's earlier one
  ob.push({ kind: 'pos', user: 'bob' });
  ob.push({ kind: 'joined', user: 'cat' });
  await flush();
  assert.equal(sent.length, 1);
  await c.advance(2000);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, '@ann #1, @bob #2, @cat #3 (3 in the queue)');
  assert.equal(ob.size, 0);
});

test('position replies use the position at SEND time; someone who left is skipped', async () => {
  const c = fakeClock();
  const positions = { ann: 4 };
  const { ob, sent } = makeOutbox(c, { positions, opts: { burst: 1 } });
  ob.push({ kind: 'picked', user: 'zed' });
  ob.push({ kind: 'joined', user: 'ann' });
  ob.push({ kind: 'pos', user: 'gone' });
  positions.ann = 2;
  await c.advance(2000);
  assert.deepEqual(sent.map((s) => s.text), ["@zed you're up!", "@ann you're #2 in the queue"]);
  assert.equal(ob.stats.skipped, 1);
});

test('429 pauses the outbox for Retry-After seconds', async () => {
  const c = fakeClock();
  let n = 0;
  const sent = [];
  const { ob } = makeOutbox(c, { send: async (t) => { n++; if (n === 1) throw Object.assign(new Error('rl'), { code: 'rate_limited', retryAfter: 7 }); sent.push(plain(t)); return {}; } });
  ob.push({ kind: 'picked', user: 'a' });
  ob.push({ kind: 'picked', user: 'b' });
  await flush(); await flush();
  assert.equal(sent.length, 0);
  await c.advance(6900);
  assert.equal(sent.length, 0);
  await c.advance(200);
  assert.equal(sent.length, 1);
});

test('self-guard: own replies recognised by id, marker, and broadcaster + same text', () => {
  let t = 0;
  const g = R.createSelfGuard({ now: () => t });
  const msg = R.render(R.DEFAULT_TEMPLATES.joined, { user: 'ann', pos: 1 });
  g.noteSent(msg, null);
  g.noteSent(null, 'kick-msg-1');
  assert.equal(g.isOwn({ id: 'kick-msg-1', text: 'anything', badges: [] }), true);
  assert.equal(g.isOwn({ id: 'x', text: 'hi' + M, badges: [] }), true);
  assert.equal(g.isOwn({ id: 'y', text: plain(msg), badges: ['broadcaster'] }), true, 'marker stripped by Kick: still caught');
  assert.equal(g.isOwn({ id: 'z', text: plain(msg), badges: ['subscriber'] }), false, 'a viewer copying the text is not the bot');
  assert.equal(g.isOwn({ id: 'w', text: '!q song', badges: ['broadcaster'] }), false, 'the broadcaster can still join');
  t += 11 * 60 * 1000;
  assert.equal(g.isOwn({ id: 'kick-msg-1', text: 'x', badges: [] }), false, 'entries expire');
});

test('a reply never matches the join command (no loops even without the guard)', () => {
  for (const k of R.KINDS) {
    const out = plain(R.render(R.DEFAULT_TEMPLATES[k], { user: 'q', users: ['q'], pos: 1, count: 1, text: '!q' }));
    assert.ok(!/^!/.test(out), `${k}: ${out}`);
  }
});
