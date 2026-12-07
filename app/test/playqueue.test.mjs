// The YouTube play-queue state machine with a fake player and a fake clock; persistence; the remote protocol; the one-player rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/load.mjs';

const ctx = load(['replies.js', 'core.js', 'youtube.js']);
const Core = ctx.ChatQueueCore;
const Y = ctx.ChatQYouTube;
const j = (x) => JSON.parse(JSON.stringify(x));
const V = (n) => String(n).repeat(11).slice(0, 11); // '11111111111'

function rig({ lane = {}, autoplay = true, saved = null, entries = 0 } = {}) {
  const L = Core.sanitizeLane({ id: 'v', name: 'v', command: '!yt', type: 'youtube', ...lane });
  const q = Core.sanitizeQueue(null);
  const clock = { t: 1000 };
  const calls = [];
  const player = {
    pos: 0,
    load(vid, o) { calls.push(['load', vid, o.start, o.autoplay]); this.pos = o.start || 0; },
    play() { calls.push(['play']); }, pause() { calls.push(['pause']); }, stop() { calls.push(['stop']); },
    time() { return this.pos; }, setVolume(v) { calls.push(['vol', v]); }
  };
  const saves = [];
  const done = [];
  const ctl = Y.createPlayQueue({
    player, lane: () => L, now: () => clock.t, open: () => Core.openEntries(q),
    markDone: (id, err) => { done.push([id, err]); Core.markDone(q, id, clock.t, err); },
    remove: (id) => Core.removeEntry(q, id), markStarted: (id) => Core.markStarted(q, id),
    persist: (p) => saves.push(p), autoplay
  });
  // add() models a request the streamer approved (that is the only kind that may play); pass { chat: true } for a raw chat request.
  const add = (user, vid, o = {}) => {
    const { chat, ...lane } = o;
    const e = Core.addEntry(q, { ...L, ...lane }, { user, text: vid, msgId: user + vid }, clock.t).entry;
    if (!chat && e.held) Core.setHeld(q, e.id, false);
    return e;
  };
  const tick = (ms) => { clock.t += ms; ctl.tick(); };
  for (let i = 0; i < entries; i++) add('u' + i, V(i + 1));
  return { L, q, clock, calls, player, saves, done, ctl, add, tick, loads: () => calls.filter((c) => c[0] === 'load') };
}

test('first start: plays the first entry, marks it started, auto-advances on end, marks done', () => {
  const r = rig({ entries: 3 });
  r.ctl.sync();
  assert.deepEqual(j(r.loads()), [['load', V(1), 0, true]]);
  assert.equal(r.q.entries[0].started, true);
  r.ctl.onPlayerState(Y.ST.PLAYING);
  assert.equal(r.ctl.status().phase, 'playing');
  r.ctl.onPlayerState(Y.ST.ENDED);
  assert.deepEqual(j([r.q.entries[0].status, r.loads().length, r.loads()[1][1]]), ['done', 2, V(2)]);
  r.ctl.onPlayerState(Y.ST.PLAYING); r.ctl.onPlayerState(Y.ST.ENDED);
  r.ctl.onPlayerState(Y.ST.PLAYING); r.ctl.onPlayerState(Y.ST.ENDED);
  assert.equal(r.ctl.status().phase, 'idle');
  assert.equal(Core.doneEntries(r.q).length, 3);
});

test('skip marks done and moves on; skip on the last one goes idle; nothing replays', () => {
  const r = rig({ entries: 2 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  r.ctl.skip();
  assert.deepEqual(j([r.q.entries[0].status, r.loads().map((c) => c[1])]), ['done', [V(1), V(2)]]);
  r.ctl.skip();
  assert.deepEqual(j([r.ctl.status().phase, Core.openEntries(r.q).length]), ['idle', 0]);
  r.ctl.sync(); r.ctl.sync();
  assert.equal(r.loads().length, 2);
});

test('remove (button or from another tab) deletes the now-playing entry and plays the next one', () => {
  const r = rig({ entries: 3 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  r.ctl.remove();
  assert.deepEqual(j([r.q.entries.length, r.loads().map((c) => c[1])]), [2, [V(1), V(2)]]);
  Core.removeEntry(r.q, r.q.entries[0].id); // removed elsewhere: sync notices
  r.ctl.sync();
  assert.deepEqual(j(r.loads().map((c) => c[1])), [V(1), V(2), V(3)]);
  Core.removeEntry(r.q, r.q.entries[0].id); r.ctl.sync();
  assert.deepEqual(j([r.ctl.status().phase, r.calls.filter((c) => c[0] === 'stop').length]), ['idle', 1]);
});

test('error: shows "can\'t be played here" briefly, then marks it done (with the code) and moves on by itself', () => {
  const r = rig({ entries: 2 }); r.ctl.sync();
  r.ctl.onPlayerError(101);
  assert.deepEqual(j([r.ctl.status().phase, r.ctl.status().label]), ['error', "Can't be played here"]);
  r.tick(1000); assert.equal(r.ctl.status().phase, 'error');
  r.tick(2000);
  assert.deepEqual(j([r.q.entries[0].status, r.q.entries[0].err, r.ctl.status().phase, r.loads().map((c) => c[1])]), ['done', 101, 'loading', [V(1), V(2)]]);
});

test('approval hold: held entries never start; approving one starts it; the playing one is not interrupted by a new held entry', () => {
  const r = rig();
  const a = r.add('ann', V(1), { chat: true }); r.ctl.sync();
  assert.deepEqual(j([a.held, r.ctl.status().phase, r.loads().length, r.ctl.status().label]), [true, 'held', 0, 'Waiting for your approval']);
  Core.setHeld(r.q, a.id, false); r.ctl.sync();
  assert.deepEqual(j([r.loads().length, r.ctl.status().phase]), [1, 'loading']);
  r.add('bo', V(2), { chat: true }); r.add('cy', V(3), { chat: true }); r.ctl.sync();
  assert.equal(r.loads().length, 1);
  r.ctl.onPlayerState(0); // ended: next is held, so wait
  assert.deepEqual(j([r.ctl.status().phase, r.loads().length]), ['held', 1]);
  Core.setHeld(r.q, r.q.entries[2].id, false); r.ctl.sync(); // cy approved, bo still held: cy plays (first approved)
  assert.deepEqual(j(r.loads().map((c) => c[1])), [V(1), V(3)]);
});

test('max play time: enforced from the player position, per video, 0 = no limit', () => {
  const r = rig({ lane: { maxPlayMins: 2 }, entries: 2 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  r.player.pos = 119; r.tick(1000); assert.equal(r.q.entries[0].status, 'open');
  r.player.pos = 120; r.tick(1000);
  assert.deepEqual(j([r.q.entries[0].status, r.loads().map((c) => c[1])]), ['done', [V(1), V(2)]]);
  const z = rig({ lane: { maxPlayMins: 0 }, entries: 1 }); z.ctl.sync(); z.ctl.onPlayerState(1);
  z.player.pos = 99999; z.tick(1000); assert.equal(z.q.entries[0].status, 'open');
});

test('pause/resume; blocked autoplay shows the click state, a click starts it, auto-advance then continues', () => {
  const r = rig({ entries: 2 }); r.ctl.sync();
  r.tick(1000); assert.equal(r.ctl.status().needsClick, false);
  r.tick(4000);
  assert.deepEqual(j([r.ctl.status().needsClick, r.ctl.status().label]), [true, 'Click to start the player']);
  r.ctl.start();
  assert.equal(r.calls.filter((c) => c[0] === 'play').length, 1);
  r.ctl.onPlayerState(1); assert.equal(r.ctl.status().needsClick, false);
  r.ctl.pause(); assert.equal(r.ctl.status().phase, 'paused');
  r.tick(60000); assert.equal(r.q.entries[0].status, 'open', 'paused never auto-advances');
  r.ctl.resume(); r.ctl.onPlayerState(1);
  r.ctl.onPlayerState(0);
  assert.deepEqual(j(r.loads().map((c) => c[1])), [V(1), V(2)]);
});

test('QUIET PLAYER: N queue mutations, settings saves, chat reconnects and state syncs during playback cause zero load/stop/play/pause calls', () => {
  const r = rig({ entries: 2 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  const before = r.calls.length;
  for (let i = 0; i < 200; i++) {
    r.add('viewer' + i, String(i % 10).repeat(11));                       // new requests (some replace in place)
    if (i % 7 === 0) Core.removeEntry(r.q, r.q.entries[r.q.entries.length - 1].id); // removals of other entries
    if (i % 5 === 0) r.q.entries.push(r.q.entries.splice(1, 1)[0]);       // reorder (not the playing entry)
    if (i % 11 === 0) Core.setHeld(r.q, r.q.entries[r.q.entries.length - 1].id, true);
    r.L.hold = i % 2 === 0; r.L.maxEntries = 100 + i;                      // settings saves
    r.ctl.sync();                                                          // what every render / storage event / reconnect does
    r.tick(300);
  }
  r.ctl.sync(); r.ctl.onPlayerState(1); r.ctl.onPlayerState(3); r.ctl.onPlayerState(5);
  assert.equal(r.calls.length, before, JSON.stringify(r.calls.slice(before, before + 5)));
  assert.equal(r.q.entries[0].id, r.q.entries.find((e) => e.started).id);
  assert.equal(r.ctl.status().phase, 'playing');
});

test('persistence: position saved about every 5 s and on pause/skip/flush; cleared when nothing plays', () => {
  const r = rig({ entries: 2 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  r.saves.length = 0;
  r.player.pos = 3; r.tick(1000); assert.equal(r.saves.length, 0);
  r.player.pos = 6; r.tick(4000);
  assert.deepEqual(j(r.saves.map((s) => [s.id === r.q.entries[0].id, s.t, s.paused])), [[true, 6, false]]);
  r.player.pos = 9; r.ctl.pause();
  assert.deepEqual(j([r.saves[1].t, r.saves[1].paused]), [9, true]);
  r.ctl.resume(); r.ctl.onPlayerState(1); r.player.pos = 10; r.ctl.flush();
  assert.equal(r.saves[r.saves.length - 1].t, 10);
  r.ctl.skip(); r.ctl.skip();
  assert.equal(r.saves[r.saves.length - 1], null);
});

test('reload mid-video: the entry comes back at its position, cued with "Click to resume" (admin); plays by itself where autoplay is allowed (OBS)', () => {
  const a = rig({ autoplay: false, entries: 3 });
  const second = a.q.entries[1];
  assert.equal(a.ctl.restore({ id: second.id, t: 73.4, paused: false }), true);
  assert.deepEqual(j(a.loads()), [['load', V(2), 73.4, false]]);
  assert.deepEqual(j([a.ctl.status().phase, a.ctl.status().needsClick, a.ctl.status().label, a.ctl.status().pos]), ['cued', true, 'Click to resume', 73]);
  a.ctl.sync(); a.tick(10000); assert.equal(a.loads().length, 1, 'waits for the click');
  a.ctl.start(); a.ctl.onPlayerState(1); a.ctl.onPlayerState(0);
  assert.deepEqual(j(a.loads().map((c) => c[1])), [V(2), V(1)], 'after the click it keeps auto-advancing (next open entry)');
  const o = rig({ autoplay: true, entries: 2 });
  o.ctl.restore({ id: o.q.entries[1].id, t: 20, paused: false });
  assert.deepEqual(j(o.loads()), [['load', V(2), 20, true]]);
  const p = rig({ autoplay: true, entries: 2 });
  p.ctl.restore({ id: p.q.entries[0].id, t: 8, paused: true });
  assert.deepEqual(j([p.loads()[0][3], p.ctl.status().phase]), [false, 'paused'], 'paused intent is kept');
});

test('reload: finished, removed or held entries never come back; empty queue is fine; stale saved state is ignored', () => {
  const r = rig({ entries: 2 });
  Core.markDone(r.q, r.q.entries[0].id, 5);
  assert.equal(r.ctl.restore({ id: r.q.entries[0].id, t: 30 }), false, 'finished');
  assert.equal(r.ctl.restore({ id: 'removed-in-other-tab', t: 30 }), false, 'removed');
  assert.equal(r.loads().length, 0);
  r.ctl.sync();
  assert.deepEqual(j(r.loads().map((c) => c[1])), [V(2)], 'plays the next open entry from 0 instead');
  const e = rig({});
  assert.equal(e.ctl.restore({ id: 'x', t: 3 }), false);
  e.ctl.sync();
  assert.deepEqual(j([e.ctl.status().phase, e.calls.length]), ['idle', 0]);
  const h = rig(); const he = h.add('a', V(1), { chat: true });
  assert.equal(h.ctl.restore({ id: he.id, t: 5 }), false, 'held');
  assert.equal(rig({}).ctl.restore(null), false);
});

test('volume is clamped, sent to the player and persisted', () => {
  const r = rig({ entries: 1 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  r.ctl.setVolume(250); r.ctl.setVolume(-5); r.ctl.setVolume(37.6);
  assert.deepEqual(j(r.calls.filter((c) => c[0] === 'vol')), [['vol', 100], ['vol', 0], ['vol', 38]]);
  assert.equal(r.saves[r.saves.length - 1].vol, 38);
  assert.equal(r.ctl.status().vol, 38);
});

test('player cannot load: nothing is skipped or burned, the reason is shown', () => {
  const r = rig({ entries: 2 }); r.ctl.unavailable('The YouTube player could not be loaded.'); r.ctl.sync(); r.tick(60000);
  assert.deepEqual(j([r.loads().length, Core.openEntries(r.q).length, r.ctl.status().label]), [0, 2, 'The YouTube player could not be loaded.']);
});

// ---- remote protocol + the single-player rule ----
test('remote commands: only known actions with clean arguments pass', () => {
  const c = Y.cleanRemoteCommand;
  assert.deepEqual(j(c({ a: 'skip', lane: 'v' })), { op: 'yt', lane: 'v', a: 'skip' });
  assert.deepEqual(j(c({ a: 'volume', lane: 'v', v: 250 })), { op: 'yt', lane: 'v', a: 'volume', v: 100 });
  assert.deepEqual(j(c({ a: 'approve', lane: 'v', id: 'abc' })), { op: 'yt', lane: 'v', a: 'approve', id: 'abc' });
  for (const bad of [null, 5, {}, { a: 'eval', lane: 'v' }, { a: 'skip' }, { a: 'skip', lane: '../x' }, { a: 'volume', lane: 'v', v: 'x' }, { a: 'approve', lane: 'v' }, { a: '__proto__', lane: 'v' }]) assert.equal(c(bad), null, JSON.stringify(bad));
});

test('one player per browser: an overlay beats an admin page, ties go to the lowest id, stale announcements are ignored', () => {
  const now = 100000;
  const ov = { hostId: 'zzz', role: 'overlay', at: now - 1000 };
  const ad = { hostId: 'aaa', role: 'admin', at: now - 1000 };
  assert.equal(Y.chooseLeader({ hostId: 'aaa', role: 'admin' }, [], now), true, 'alone: plays');
  assert.equal(Y.chooseLeader({ hostId: 'aaa', role: 'admin' }, [ov], now), false, 'admin yields to an overlay player');
  assert.equal(Y.chooseLeader({ hostId: 'zzz', role: 'overlay' }, [ad], now), true, 'overlay keeps playing');
  assert.equal(Y.chooseLeader({ hostId: 'aaa', role: 'admin' }, [{ ...ov, at: now - 60000 }], now), true, 'overlay went quiet: admin may play');
  assert.equal(Y.chooseLeader({ hostId: 'bbb', role: 'overlay' }, [{ hostId: 'ccc', role: 'overlay', at: now }], now), true);
  assert.equal(Y.chooseLeader({ hostId: 'ccc', role: 'overlay' }, [{ hostId: 'bbb', role: 'overlay', at: now }], now), false);
  assert.equal(Y.chooseLeader({ hostId: 'aaa', role: 'admin' }, [{ hostId: 'aaa', role: 'admin', at: now }], now), true, 'own echo is ignored');
});

test('remote protocol: a remote command reaches the player page; its status travels back', () => {
  // The page-level glue is: remote sends cleanRemoteCommand(...); the player page applies it to its controller and announces status().
  const r = rig({ entries: 3 }); r.ctl.sync(); r.ctl.onPlayerState(1);
  const apply = (raw) => {
    const c = Y.cleanRemoteCommand(raw); if (!c) return false;
    if (c.a === 'skip') r.ctl.skip(); else if (c.a === 'pause') r.ctl.pause(); else if (c.a === 'resume') r.ctl.resume();
    else if (c.a === 'volume') r.ctl.setVolume(c.v); else if (c.a === 'remove') r.ctl.remove(); else if (c.a === 'start') r.ctl.start();
    else if (c.a === 'approve') Core.setHeld(r.q, c.id, false);
    return true;
  };
  apply({ a: 'pause', lane: 'v' });
  assert.deepEqual(j([r.ctl.status().phase, r.ctl.status().user, r.ctl.status().vid]), ['paused', 'u0', V(1)]);
  apply({ a: 'resume', lane: 'v' }); r.ctl.onPlayerState(1);
  apply({ a: 'skip', lane: 'v' });
  const s = r.ctl.status();
  assert.deepEqual(j([s.user, s.vid, s.next.map((n) => n.user)]), ['u1', V(2), ['u2']]);
  apply({ a: 'remove', lane: 'v' });
  assert.equal(r.ctl.status().user, 'u2');
  assert.equal(apply({ a: 'rm -rf', lane: 'v' }), false);
});
