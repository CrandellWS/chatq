// Lanes: command routing, per-lane rules, schema v3 migration, YouTube id/URL parsing, reply naming.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/load.mjs';

const ctx = load(['replies.js', 'core.js']);
const Core = ctx.ChatQueueCore;
const R = ctx.ChatQReplies;
const j = (x) => JSON.parse(JSON.stringify(x));
const mk = (lanes, extra = {}) => Core.sanitizeSettings({ lanes, ...extra });
const text = (id, command, o = {}) => ({ id, name: id, command, type: 'text', ...o });
const yt = (id, command, o = {}) => ({ id, name: id, command, type: 'youtube', ...o });

test('default install: exactly one lane with !q, mirrors the old single-queue fields', () => {
  const s = Core.sanitizeSettings(null);
  assert.equal(s.lanes.length, 1);
  assert.deepEqual(j([s.lanes[0].id, s.lanes[0].command, s.lanes[0].type, s.command, s.open, s.maxEntries]), ['main', '!q', 'text', '!q', true, 500]);
});

test('zero lanes (missing, empty, all invalid) become the default lane; legacy fields carry over', () => {
  for (const lanes of [undefined, [], [null, { id: 'BAD ID', command: '!x' }]]) assert.equal(Core.sanitizeSettings({ lanes }).lanes.length, 1);
  const s = Core.sanitizeSettings({ command: '!sr', open: false, maxEntries: 12, textMode: false, title: 'Songs' });
  assert.deepEqual(j(s.lanes.map((l) => [l.id, l.command, l.open, l.maxEntries, l.textMode, l.name])), [['main', '!sr', false, 12, false, 'Songs']]);
});

test('lanes: unique ids and commands, at most 8, ids cannot be prototype names', () => {
  const s = mk([text('a', '!a'), text('a', '!b'), text('b', '!A'), text('__proto__', '!c'), text('c', '!c')]);
  assert.deepEqual(j(s.lanes.map((l) => l.id)), ['a', 'c']);
  const many = Array.from({ length: 12 }, (_, i) => text('l' + i, '!c' + i));
  assert.equal(mk(many).lanes.length, 8);
});

test('command routing across lanes: each message goes to exactly one lane, case-insensitive, prefix-safe', () => {
  const s = mk([text('main', '!q'), text('songs', '!sr'), yt('vids', '!yt')]);
  const r = (m) => { const x = Core.routeCommand(s, m); return x ? [x.lane.id, x.rest] : null; };
  assert.deepEqual(r('!q hi'), ['main', 'hi']);
  assert.deepEqual(r('!SR my song'), ['songs', 'my song']);
  assert.deepEqual(r('!yt dQw4w9WgXcQ'), ['vids', 'dQw4w9WgXcQ']);
  assert.equal(r('!queue'), null);
  assert.equal(r('!ytx abc'), null);
  assert.equal(r('hey !q'), null);
  assert.equal(r('!pos'), null);
});

test('lane edits: add/update/remove validate commands (unique, mod words, format) and keep one lane', () => {
  let s = Core.sanitizeSettings(null);
  assert.equal(Core.addLane(s, { name: 'x', command: '!q', type: 'text' }).ok, false);
  assert.equal(Core.addLane(s, { name: 'x', command: 'no spaces', type: 'text' }).ok, false);
  const a = Core.addLane(s, { name: 'Videos', command: 'yt', type: 'youtube' });
  assert.equal(a.ok, true);
  assert.deepEqual(j([a.lane.command, a.lane.type, a.lane.maxEntries, a.lane.textMode]), ['!yt', 'youtube', 50, false]);
  s = Core.sanitizeSettings({ ...s, lanes: a.lanes });
  assert.equal(s.lanes.length, 2);
  assert.equal(Core.updateLane(s, a.lane.id, { command: '!q' }).ok, false);
  assert.equal(Core.updateLane(s, a.lane.id, { command: '!play' }).lane.command, '!play');
  assert.equal(Core.updateLane(s, a.lane.id, { type: 'text' }).lane.type, 'youtube', 'type cannot change');
  s.modCommands = true;
  assert.equal(Core.addLane(s, { name: 'n', command: '!next', type: 'text' }).ok, false);
  assert.equal(Core.removeLane(s, a.lane.id).lanes.length, 1);
  assert.equal(Core.removeLane(Core.sanitizeSettings(null), 'main').ok, false);
});

test('mod commands turn off if any lane command is a mod word; findLane by id, command or name', () => {
  assert.equal(mk([text('a', '!a'), text('b', '!next')], { modCommands: true }).modCommands, false);
  assert.equal(mk([text('a', '!a'), text('b', '!b')], { modCommands: true }).modCommands, true);
  const s = mk([text('main', '!q', { name: 'Queue' }), yt('v', '!yt', { name: 'Videos' })]);
  assert.deepEqual(j([Core.findLane(s, 'v').id, Core.findLane(s, 'yt').id, Core.findLane(s, '!YT').id, Core.findLane(s, 'videos').id, Core.findLane(s, 'zzz')]), ['v', 'v', 'v', 'v', null]);
  assert.equal(Core.commandArg('!next  videos now'), 'videos now');
});

test('per-lane rules: one open entry per viewer per lane, replace in place, done/remove/clear are per lane', () => {
  const s = mk([text('main', '!q'), text('songs', '!sr', { maxEntries: 2 })]);
  const [A, B] = s.lanes;
  const qa = Core.sanitizeQueue(null), qb = Core.sanitizeQueue(null);
  assert.equal(Core.addEntry(qa, A, { user: 'Ann', text: 'one' }, 1).action, 'added');
  assert.equal(Core.addEntry(qb, B, { user: 'ann', text: 'two' }, 1).action, 'added', 'same viewer, other lane: own spot');
  assert.equal(Core.addEntry(qa, A, { user: 'ANN', text: 'three' }, 2).action, 'updated');
  assert.deepEqual(j([qa.entries.length, qa.entries[0].text, qb.entries[0].text]), [1, 'three', 'two']);
  Core.addEntry(qb, B, { user: 'bo' }, 3);
  assert.equal(Core.addEntry(qb, B, { user: 'cy' }, 4).reason, 'full', 'caps are per lane');
  assert.equal(Core.addEntry(qa, A, { user: 'cy' }, 4).action, 'added');
  Core.markDone(qb, qb.entries[0].id, 5); Core.clearAll(qa);
  assert.deepEqual(j([qa.entries.length, Core.openEntries(qb).length, Core.doneEntries(qb).length]), [0, 1, 1]);
  assert.equal(Core.addEntry(qb, { ...B, open: false }, { user: 'dd' }, 6).reason, 'closed');
});

test('draw records are per lane; previous winners are looked up per lane', () => {
  const rec = (id, lane, key) => ({ id, at: 1, seed: '0'.repeat(32), listHash: 'a'.repeat(64), size: 2, users: [key, 'x'], count: 1, lane, winners: [{ user: key, key, index: 0 }] });
  const d = Core.sanitizeDraws({ draws: [rec('d1', 'songs', 'ann'), rec('d2', 'main', 'bo'), rec('d3', 'BAD LANE', 'cy')] });
  assert.deepEqual(j(Core.previousWinners(d, 'songs')), ['ann']);
  assert.deepEqual(j(Core.previousWinners(d, 'main')), ['bo', 'cy']);
  assert.deepEqual(j(Core.previousWinners(d)), ['ann', 'bo', 'cy']);
});

test('migration v2 -> v3: the single queue becomes the default lane, nothing lost, settings keep their values', () => {
  const entries = [{ id: 'm_kick:1', user: 'Sam', text: 'a', joinedAt: 1, status: 'open', doneAt: null, src: 'chat', badges: [] },
    { id: 'e2', user: 'Kim', text: 'old', joinedAt: 2, status: 'done', doneAt: 3, src: 'manual', badges: [] }];
  const m = Core.migrate({ settings: { v: 2, channel: 'chan', command: '!sr', open: false, maxEntries: 40, title: 'Songs', modCommands: true },
    entries: { v: 2, entries: entries }, picked: { v: 2, id: 'm_kick:1' }, seen: { v: 2, ids: ['kick:1'] } });
  assert.deepEqual(j([m.settings.v, m.settings.lanes.length, m.settings.lanes[0].command, m.settings.lanes[0].open, m.settings.lanes[0].name, m.settings.channel]), [3, 1, '!sr', false, 'Songs', 'chan']);
  const q = m.queues.main;
  assert.deepEqual(j([q.entries.map((e) => e.id), q.picked, q.seen, m.report.kept, m.report.needsWrite]), [['m_kick:1', 'e2'], 'm_kick:1', ['kick:1'], 2, true]);
  assert.deepEqual(j(m.playstate), { lanes: {} }, 'no saved positions: safely empty');
  // v3 data round-trips and the stale v2 copies are then ignored
  const saved = j({ settings: m.settings, queues: { v: 3, lanes: { main: { entries: q.entries, picked: q.picked, seen: q.seen } } }, entries: { v: 2, entries: [] }, draws: { v: 3, draws: [], banner: null }, modlog: { v: 3, lines: [], clearArmedAt: 0 } });
  const b = Core.migrate(saved);
  assert.deepEqual(j([b.report.needsWrite, b.queues.main.entries.length, JSON.stringify(b.settings) === JSON.stringify(m.settings)]), [false, 2, true]);
});

test('migration: queues of deleted lanes are dropped, missing ones start empty, garbage playstate is ignored', () => {
  const s = mk([text('main', '!q'), text('b', '!b')]);
  const m = Core.migrate({ settings: j(s), queues: { v: 3, lanes: { main: { entries: [{ id: 'x', user: 'u' }] }, gone: { entries: [{ id: 'y', user: 'v' }] } } },
    playstate: { v: 3, lanes: { b: { id: 'e1', t: -4 }, main: 'nope', '__proto__': { id: 'z' }, c: { id: 'q', t: 12.5, paused: true } } } });
  assert.deepEqual(j([Object.keys(m.queues), m.queues.main.entries.length, m.queues.b.entries.length]), [['main', 'b'], 1, 0]);
  assert.deepEqual(j(m.playstate.lanes), { b: { id: 'e1', t: 0, paused: false, vol: null, at: 0 }, c: { id: 'q', t: 12.5, paused: true, vol: null, at: 0 } });
});

test('replies name the lane only when it is given (more than one lane)', () => {
  const t = R.DEFAULT_TEMPLATES;
  assert.equal(R.render(t.joined, { user: 'ann', pos: 2, count: 3 }), "@ann you're #2 in the queue" + R.MARKER);
  assert.equal(R.render(t.joined, { user: 'ann', pos: 2, count: 3, lane: 'Songs' }), "@ann you're #2 in the queue (Songs)" + R.MARKER);
  assert.equal(R.render('{lane}: @{user} up', { user: 'ann', lane: 'Songs' }), 'Songs: @ann up' + R.MARKER);
  assert.equal(R.render('@{user} hi {lane}', { user: 'ann' }), '@ann hi' + R.MARKER);
});

// ---- YouTube ids ----
const ID = 'dQw4w9WgXcQ';
test('parseVideoId: valid bare ids', () => {
  for (const x of [ID, 'abcdefghijk', 'A_-A_-A_-A_', '-_-_-_-_-_-', '  ' + ID + '  ', ID + ' great song', ID + '\tx']) assert.equal(Core.parseVideoId(x), x.trim().split(/\s+/)[0]);
});
test('parseVideoId: every URL shape', () => {
  const ok = [`https://www.youtube.com/watch?v=${ID}`, `http://youtube.com/watch?v=${ID}&t=42s`, `https://www.youtube.com/watch?feature=share&v=${ID}`,
    `https://youtu.be/${ID}`, `https://youtu.be/${ID}?si=abc&t=3`, `youtu.be/${ID}`, `www.youtube.com/watch?v=${ID}`, `youtube.com/shorts/${ID}`,
    `https://www.youtube.com/shorts/${ID}?feature=share`, `https://www.youtube.com/embed/${ID}`, `https://www.youtube-nocookie.com/embed/${ID}?start=4`,
    `https://m.youtube.com/watch?v=${ID}#t=1`, `https://music.youtube.com/watch?v=${ID}&list=RDAMVM${ID}`, `https://www.youtube.com/live/${ID}`, `https://www.youtube.com/v/${ID}`,
    `HTTPS://WWW.YOUTUBE.COM/watch?v=${ID}`, `https://youtu.be/${ID}/`, `https://www.youtube.com/watch?v=${ID}&list=PLxyz`];
  for (const x of ok) assert.equal(Core.parseVideoId(x), ID, x);
  assert.equal(Core.parseVideoId(`https://youtu.be/${ID} lol check this`), ID);
});
test('parseVideoId: junk, look-alikes, wrong lengths, trailing punctuation are rejected', () => {
  const bad = ['', '   ', 'hello', 'dQw4w9WgXc', 'dQw4w9WgXcQQ', 'dQw4w9WgXc!', ID + '.', ID + ',', ID + ')', '(' + ID, ID + '?', '<' + ID + '>', 'dQw4w9 WgXcQ',
    'https://evil.example/watch?v=' + ID, 'https://youtube.com.evil.example/watch?v=' + ID, 'https://notyoutube.com/watch?v=' + ID, 'https://youtu.be.evil.example/' + ID,
    'https://evilyoutu.be/' + ID, 'https://youtube.com@evil.example/watch?v=' + ID, 'https://user:pw@www.youtube.com/watch?v=' + ID, 'https://www.youtube.com:8080/watch?v=' + ID,
    'https://www.youtube.com/watch?v=' + ID + 'X', 'https://www.youtube.com/watch?v=dQw4w9WgXc', 'https://www.youtube.com/watch?v=' + ID + '.', 'https://www.youtube.com/watch?x=' + ID,
    'https://www.youtube.com/watch?v=%64Qw4w9WgXcQ', 'https://youtu.be/' + ID + '.', 'https://youtu.be/', 'https://www.youtube.com/', 'https://www.youtube.com/channel/' + ID,
    'https://www.youtube.com/playlist?list=' + ID, 'ftp://youtu.be/' + ID, 'javascript:alert(1)', 'https://youtu.be/' + ID.slice(0, 10) + 'а', 'data:text/html,' + ID, 'x'.repeat(2000)];
  for (const x of bad) assert.equal(Core.parseVideoId(x), null, JSON.stringify(x));
  assert.equal(Core.parseVideoId(null), null);
  assert.equal(Core.parseVideoId(undefined), null);
  assert.equal(Core.parseVideoId({}), null);
});
test('thumbUrl only for a valid id', () => {
  assert.equal(Core.thumbUrl(ID), `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`);
  assert.equal(Core.thumbUrl('../x'), '');
});

test('YouTube lane joins: id/URL accepted, junk ignored, per-viewer cap, replace-in-place, max queue, hold, playing video never replaced', () => {
  const L = (o = {}) => Core.sanitizeLane({ id: 'v', name: 'v', command: '!yt', type: 'youtube', ...o });
  const q = Core.sanitizeQueue(null);
  assert.equal(Core.addEntry(q, L(), { user: 'Ann', text: 'nonsense' }, 1).reason, 'invalid');
  const a = Core.addEntry(q, L(), { user: 'Ann', text: `https://youtu.be/${ID}`, msgId: 'k:1' }, 1);
  assert.deepEqual(j([a.action, a.entry.vid, a.entry.text, a.entry.held]), ['added', ID, ID, true]);
  assert.equal(Core.addEntry(q, L(), { user: 'ann', text: ID }, 2).action, 'unchanged');
  assert.equal(Core.addEntry(q, L(), { user: 'ann', text: 'abcdefghijk' }, 3).action, 'updated', 'cap 1: replaced in place');
  assert.equal(q.entries[0].vid, 'abcdefghijk');
  Core.markStarted(q, q.entries[0].id);
  assert.equal(Core.addEntry(q, L(), { user: 'ann', text: 'zzzzzzzzzzz' }, 4).reason, 'viewer_cap', 'the playing video is not replaced');
  const q2 = Core.sanitizeQueue(null);
  assert.equal(Core.addEntry(q2, L({ perViewer: 2 }), { user: 'bo', text: 'aaaaaaaaaaa' }, 1).action, 'added');
  assert.equal(Core.addEntry(q2, L({ perViewer: 2 }), { user: 'bo', text: 'bbbbbbbbbbb' }, 2).action, 'added');
  assert.equal(Core.addEntry(q2, L({ perViewer: 2 }), { user: 'bo', text: 'ccccccccccc' }, 3).reason, 'viewer_cap');
  const q3 = Core.sanitizeQueue(null);
  Core.addEntry(q3, L({ maxEntries: 1 }), { user: 'x', text: 'aaaaaaaaaaa' }, 1);
  assert.equal(Core.addEntry(q3, L({ maxEntries: 1 }), { user: 'y', text: 'bbbbbbbbbbb' }, 2).reason, 'full');
  const q4 = Core.sanitizeQueue(null);
  assert.equal(Core.addEntry(q4, L({ hold: false }), { user: 'x', text: 'aaaaaaaaaaa' }, 1).entry.held, true); // a stored hold:false changes nothing
  assert.equal(Core.addEntry(q4, L({ hold: true }), { user: 'streamer', text: 'bbbbbbbbbbb', manual: true }, 2).entry.held, false);
  assert.equal(Core.addEntry(Core.sanitizeQueue(null), L({ open: false }), { user: 'x', text: ID }, 1).reason, 'closed');
});
