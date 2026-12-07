// Song requests (!sr): parsing, YouTube-id routing, per-viewer limit, cooldown, hostile text, the !song setting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/load.mjs';

const ctx = load(['replies.js', 'core.js']);
const Core = ctx.ChatQueueCore;
const j = (x) => JSON.parse(JSON.stringify(x));
const S = (lanes, extra = {}) => Core.sanitizeSettings({ lanes, ...extra });
const songs = (o = {}) => ({ id: 'songs', name: 'Songs', command: '!sr', type: 'songs', ...o });
const ytl = (o = {}) => ({ id: 'vids', name: 'Vids', command: '!yt', type: 'youtube', ...o });
const txt = (o = {}) => ({ id: 'main', name: 'Queue', command: '!q', type: 'text', ...o });
const join = (q, lane, user, text, now = 1000) => Core.addEntry(q, lane, { user, text }, now);
const fresh = () => ({ entries: [], picked: null, seen: [] });

test('!sr is a lane type with defaults: 1 active request, 30 s cooldown; settings are clamped', () => {
  const s = S([txt(), songs()]);
  assert.deepEqual(j([s.lanes[1].type, s.lanes[1].perViewer, s.lanes[1].cooldownSecs, s.lanes[1].textMode]), ['songs', 1, 30, true]);
  const t = S([songs({ perViewer: 99, cooldownSecs: -5 })]);
  assert.deepEqual(j([t.lanes[0].perViewer, t.lanes[0].cooldownSecs]), [10, 0]);
  assert.equal(S([songs({ cooldownSecs: 99999 })]).lanes[0].cooldownSecs, 3600);
  const a = Core.addLane(Core.sanitizeSettings(null), { name: 'Songs', command: 'sr', type: 'songs' });
  assert.equal(a.ok, true);
  assert.deepEqual(j([a.lane.command, a.lane.type, a.lane.maxEntries]), ['!sr', 'songs', 50]);
  assert.equal(Core.updateLane(S([txt(), songs()]), 'songs', { perViewer: 3, cooldownSecs: 5 }).lane.perViewer, 3);
});

test('!sr routing: configurable command; !q keeps working; free text stays in the songs lane', () => {
  const s = S([txt(), songs({ command: '!request' })]);
  const r = (m) => { const x = Core.routeCommand(s, m); return x ? [x.lane.id, x.rest] : null; };
  assert.deepEqual(r('!request Queen - Bohemian Rhapsody'), ['songs', 'Queen - Bohemian Rhapsody']);
  assert.deepEqual(r('!REQUEST x'), ['songs', 'x']);
  assert.deepEqual(r('!q hello'), ['main', 'hello']);
  assert.equal(r('!sr x'), null, 'the old command no longer matches once renamed');
});

test('!sr with a YouTube id or link routes to the YouTube lane when there is one', () => {
  const s = S([txt(), songs(), ytl()]);
  const r = (m) => { const x = Core.routeCommand(s, m); return x ? x.lane.id : null; };
  assert.equal(r('!sr dQw4w9WgXcQ'), 'vids');
  assert.equal(r('!sr https://youtu.be/dQw4w9WgXcQ?t=5'), 'vids');
  assert.equal(r('!sr Rick Astley - Never Gonna Give You Up'), 'songs');
  assert.equal(r('!sr Radioactive'), 'songs', 'an 11-letter song title is not mistaken for an id');
  assert.equal(r('!sr Californiaaa'), 'songs');
  // no YouTube lane: stays a song, keeps the id for the thumbnail
  const s2 = S([txt(), songs()]);
  assert.equal(Core.routeCommand(s2, '!sr dQw4w9WgXcQ').lane.id, 'songs');
  const q = fresh(); const lane = s2.lanes[1];
  const res = join(q, lane, 'ann', 'dQw4w9WgXcQ');
  assert.deepEqual(j([res.ok, res.entry.vid, res.entry.text]), [true, 'dQw4w9WgXcQ', 'dQw4w9WgXcQ']);
  assert.equal(join(fresh(), lane, 'bo', 'Radioactive').entry.vid, '');
});

test('!sr text: "artist - title" is kept (cleaned); empty requests are ignored', () => {
  const lane = S([songs()]).lanes[0]; const q = fresh();
  assert.equal(join(q, lane, 'ann', '   ').reason, 'invalid');
  assert.equal(join(q, lane, 'ann', '').reason, 'invalid');
  assert.equal(join(q, lane, 'ann', 'Daft Punk - One More Time').entry.text, 'Daft Punk - One More Time');
  assert.deepEqual(j(Core.splitSong('Daft Punk - One More Time')), { artist: 'Daft Punk', title: 'One More Time' });
  assert.deepEqual(j(Core.splitSong('Just a title')), { artist: '', title: 'Just a title' });
  assert.deepEqual(j(Core.splitSong('Beyonce – Halo')), { artist: 'Beyonce', title: 'Halo' });
  assert.deepEqual(j(Core.splitSong('x-ray')), { artist: '', title: 'x-ray' });
  assert.equal(join(fresh(), lane, 'cy', 'a'.repeat(900)).entry.text.length, 200);
});

test('per-viewer limit: default 1 active request; done frees the slot; configurable; names are case-insensitive', () => {
  const lane = S([songs({ cooldownSecs: 0 })]).lanes[0]; const q = fresh();
  assert.equal(join(q, lane, 'Ann', 'A - 1').ok, true);
  assert.equal(join(q, lane, 'ann', 'A - 2').reason, 'viewer_cap');
  assert.equal(join(q, lane, 'bo', 'B - 1').ok, true);
  Core.markDone(q, q.entries[0].id, 2000);
  assert.equal(join(q, lane, 'ann', 'A - 2', 3000).ok, true, 'a finished song frees the slot');
  const lane3 = S([songs({ perViewer: 3, cooldownSecs: 0 })]).lanes[0]; const q3 = fresh();
  for (let i = 0; i < 3; i++) assert.equal(join(q3, lane3, 'cy', 'C - ' + i).ok, true);
  assert.equal(join(q3, lane3, 'cy', 'C - 4').reason, 'viewer_cap');
  assert.equal(Core.openEntries(q3).length, 3);
});

test('cooldown: counted from the last request even after it was played; 0 turns it off; independent per viewer', () => {
  const lane = S([songs({ perViewer: 5, cooldownSecs: 30 })]).lanes[0]; const q = fresh();
  assert.equal(join(q, lane, 'ann', 'A - 1', 100000).ok, true);
  const r = join(q, lane, 'ann', 'A - 2', 110000);
  assert.deepEqual(j([r.ok, r.reason, r.waitSecs]), [false, 'cooldown', 20]);
  assert.equal(join(q, lane, 'bo', 'B - 1', 110000).ok, true, 'another viewer is not affected');
  Core.markDone(q, q.entries[0].id, 111000);
  assert.equal(join(q, lane, 'ann', 'A - 2', 120000).reason, 'cooldown', 'playing the song does not reset the clock');
  assert.equal(join(q, lane, 'ann', 'A - 2', 130000).ok, true, 'exactly at the cooldown it is allowed');
  const l0 = S([songs({ perViewer: 5, cooldownSecs: 0 })]).lanes[0]; const q0 = fresh();
  assert.equal(join(q0, l0, 'ann', 'a', 5).ok, true); assert.equal(join(q0, l0, 'ann', 'b', 5).ok, true);
});

test('closed lane, full lane and the streamer adding by hand', () => {
  const lane = S([songs({ maxEntries: 2, cooldownSecs: 60 })]).lanes[0]; const q = fresh();
  assert.equal(join(q, lane, 'a', 'x - 1').ok, true); assert.equal(join(q, lane, 'b', 'x - 2').ok, true);
  assert.equal(join(q, lane, 'c', 'x - 3').reason, 'full');
  assert.equal(Core.addEntry(q, { ...lane, open: false }, { user: 'd', text: 'x - 4' }, 1).reason, 'closed');
  const m = Core.addEntry(q, { ...lane, maxEntries: 9 }, { user: 'a', text: 'x - 5', manual: true }, 1001);
  assert.equal(m.ok, true, 'manual adds skip the viewer limit and the cooldown');
});

test('hostile text is stored as plain text and never as markup: XSS payloads, control characters, bidi, huge names', () => {
  const lane = S([songs({ cooldownSecs: 0, perViewer: 10 })]).lanes[0]; const q = fresh();
  const payloads = ['<img src=x onerror=alert(1)>', '<script>alert(1)</script> - x', '"><svg/onload=alert(1)>', 'javascript:alert(1)',
    'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ', '‮evil‬ - song', 'a\u0000b\u0007c', '${alert(1)}', "'; DROP TABLE q;--"];
  for (const p of payloads) {
    const r = Core.addEntry(q, lane, { user: '<b>mal</b>' + Math.random(), text: p }, 1);
    if (!r.ok) continue;
    assert.equal(r.entry.vid, '', 'no id: no thumbnail URL can be built from hostile text');
    assert.doesNotMatch(r.entry.text, /[\u0000-\u001F‪-‮]/);
  }
  assert.ok(q.entries.some((e) => e.text.includes('<img')), 'markup characters are kept as inert text (the page uses textContent)');
  // a poisoned vid in storage is dropped by the sanitizer, so a thumbnail URL is only ever built from 11 safe characters
  const bad = Core.sanitizeEntry({ id: 'e1', user: 'u', text: 't', vid: '"><script>1', status: 'open', joinedAt: 1 });
  assert.equal(bad.vid, '');
  assert.equal(Core.thumbUrl('"><script>1'), '');
  const bigUser = Core.addEntry(fresh(), lane, { user: 'U'.repeat(500), text: 'a - b' }, 1);
  assert.ok(bigUser.entry.user.length <= 40);
});

test('!song (now playing card) setting: off by default, validated, never clashes with a lane command', () => {
  assert.deepEqual(j([Core.sanitizeSettings(null).nowCmd, Core.sanitizeSettings(null).nowSecs]), ['', 8]);
  assert.equal(Core.sanitizeSettings({ nowCmd: 'song' }).nowCmd, '!song');
  assert.equal(Core.sanitizeSettings({ nowCmd: 'two words' }).nowCmd, '');
  assert.equal(Core.sanitizeSettings({ nowCmd: '!sr', lanes: [songs()] }).nowCmd, '', 'a lane command wins');
  assert.equal(Core.sanitizeSettings({ nowSecs: 9999 }).nowSecs, 60);
  assert.equal(Core.sanitizeSettings({ nowSecs: 0 }).nowSecs, 2);
  const s = Core.sanitizeSettings({ nowCmd: '!song' });
  assert.match(Core.checkLaneCommand(s, '!song'), /Now Playing/);
});
