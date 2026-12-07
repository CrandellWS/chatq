// Music provider lanes (Spotify / SoundCloud / Jamendo): strict id parsing, smart !sr routing, approval hold, hostile input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/load.mjs';

const ctx = load(['replies.js', 'core.js']);
const Core = ctx.ChatQueueCore;
const j = (x) => JSON.parse(JSON.stringify(x));
const ID = '4uLU6hMCjMI75M1A2tKUQC';           // 22 base62
const L = (type, o = {}) => ({ id: type, name: type, command: { spotify: '!spotify', soundcloud: '!sc', jamendo: '!jam', songs: '!sr', youtube: '!yt', text: '!q' }[type], type, open: true, ...o });
const S = (...lanes) => Core.sanitizeSettings({ lanes });
const fresh = () => ({ entries: [], picked: null, seen: [] });
const TRACK = { id: '1234567', name: 'Calm Waters', artist_name: 'The Artist', audio: 'https://prod-1.storage.jamendo.com/?trackid=1234567&format=mp32&from=app' };

test('spotify ids: bare 22 base62, open.spotify.com links, uri; everything else is rejected', () => {
  const ok = [ID, ' ' + ID + ' nice', `https://open.spotify.com/track/${ID}`, `https://open.spotify.com/track/${ID}?si=abc123`, `open.spotify.com/track/${ID}`,
    `https://open.spotify.com/intl-de/track/${ID}`, `https://open.spotify.com/intl-pt-br/track/${ID}/`, `spotify:track:${ID}`];
  for (const x of ok) assert.equal(Core.parseSpotifyId(x), ID, x);
  const bad = ['', 'hello', ID.slice(1), ID + 'x', ID.slice(0, 21) + '-', ID.slice(0, 21) + '.', `https://open.spotify.com/album/${ID}`, `https://open.spotify.com/playlist/${ID}`,
    `https://open.spotify.com.evil.example/track/${ID}`, `https://evil.example/track/${ID}`, `https://open.spotify.com@evil.example/track/${ID}`, `https://user:pw@open.spotify.com/track/${ID}`,
    `https://open.spotify.com:8080/track/${ID}`, `http://open.spotify.com/track/${ID}`.replace('http:', 'ftp:'), `https://open.spotify.com/track/${ID}/../x`, `https://open.spotify.com/track/${ID}x`,
    `javascript:alert(1)//open.spotify.com/track/${ID}`, `spotify:album:${ID}`, `spotify:track:${ID}x`, '"><script>alert(1)</script>', 'a'.repeat(700)];
  for (const x of bad) assert.equal(Core.parseSpotifyId(x), null, x);
  assert.equal(Core.spotifyEmbedUrl(ID), `https://open.spotify.com/embed/track/${ID}`);
  assert.equal(Core.spotifyEmbedUrl('../../x'), '');
  assert.equal(Core.parseSpotifyId('Thunderstruckkkkkkkkkkk', true), null, 'a 22-letter word is a title, not an id, in smart routing');
});

test('soundcloud: soundcloud.com track links and the short form artist/track; playlists, profiles, look-alike hosts rejected', () => {
  const ok = { 'https://soundcloud.com/some-artist/cool_track-1': 'some-artist/cool_track-1', 'https://www.soundcloud.com/a/b?si=x&utm_source=y': 'a/b', 'soundcloud.com/a/b/': 'a/b',
    'https://m.soundcloud.com/a/b': 'a/b', 'artist/track': 'artist/track', 'Artist_1/My-Track': 'Artist_1/My-Track' };
  for (const [x, want] of Object.entries(ok)) assert.equal(Core.parseSoundcloudPath(x), want, x);
  const bad = ['', 'artist', 'artist/track/extra', 'https://soundcloud.com/artist', 'https://soundcloud.com/artist/sets/mix', 'https://soundcloud.com/artist/sets', 'https://soundcloud.com/discover/sets',
    'https://soundcloud.com/you/likes', 'discover/track', 'https://soundcloud.com.evil.example/a/b', 'https://evil.example/a/b', 'https://soundcloud.com@evil.example/a/b', 'https://u:p@soundcloud.com/a/b',
    'https://soundcloud.com:444/a/b', 'artist/tra ck'.split(' ')[0] + '%2F', 'a/<script>', 'a/b"onload="x', 'a/b.mp3', '../etc/passwd', 'javascript:alert(1)/x', 'https://w.soundcloud.com/player/?url=x', 'a'.repeat(500) + '/b'];
  for (const x of bad) assert.equal(Core.parseSoundcloudPath(x), null, x);
  const e = Core.soundcloudEmbedUrl('artist/track');
  assert.equal(e, 'https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Ftrack&auto_play=true&hide_related=true&show_comments=false&visual=false');
  assert.equal(Core.soundcloudEmbedUrl('a/b&evil=1'), '');
  assert.equal(Core.soundcloudEmbedUrl('https://soundcloud.com/a/b'), '', 'embed needs the canonical path, not a link');
});

test('jamendo: key shape, search URL is encoded, audio only from the documented audio host, API result is reduced field by field', () => {
  assert.equal(Core.jamendoSearchUrl('abcd1234', 'Daft Punk & "One More" <b>'), 'https://api.jamendo.com/v3.0/tracks/?client_id=abcd1234&format=json&limit=1&audioformat=mp32&search=Daft%20Punk%20%26%20%22One%20More%22%20%3Cb%3E');
  for (const k of ['', 'a', 'abc d', 'abcd&x=1', 'abcd?', 'a'.repeat(41), '../x']) assert.equal(Core.jamendoSearchUrl(k, 'x'), '', k);
  assert.equal(Core.jamendoSearchUrl('abcd1234', '   '), '');
  assert.equal(Core.jamendoAudioUrl(TRACK.audio), TRACK.audio);
  for (const u of ['http://prod-1.storage.jamendo.com/?x', 'https://evil.example/?x', 'https://prod-1.storage.jamendo.com.evil.example/', 'https://u:p@prod-1.storage.jamendo.com/', 'https://prod-1.storage.jamendo.com:8443/',
    'javascript:alert(1)', 'https://prod-1.storage.jamendo.com/" onerror="x', 'data:audio/mp3;base64,AAAA', '', 5, null]) assert.equal(Core.jamendoAudioUrl(u), '', String(u));
  assert.deepEqual(j(Core.sanitizeJamendoTrack(TRACK)), { id: '1234567', title: 'Calm Waters', artist: 'The Artist', audio: TRACK.audio });
  assert.equal(Core.sanitizeJamendoTrack({ ...TRACK, audio: 'https://evil.example/a.mp3' }), null);
  assert.equal(Core.sanitizeJamendoTrack({ ...TRACK, id: '12;DROP' }), null);
  assert.equal(Core.sanitizeJamendoTrack({ ...TRACK, name: '' }), null);
  assert.equal(Core.sanitizeJamendoTrack(null), null);
  assert.equal(Core.sanitizeSettings({ jamendoId: 'abcd1234' }).jamendoId, 'abcd1234');
  assert.equal(Core.sanitizeSettings({ jamendoId: '"><script>' }).jamendoId, '');
  assert.equal(Core.sanitizeSettings(null).jamendoId, '', 'no key unless the streamer pastes their own');
});

test('provider lanes: own commands, always held, limit and cooldown; invalid input ignored', () => {
  const s = S(L('spotify'), L('soundcloud'), L('jamendo'));
  assert.deepEqual(j(s.lanes.map((l) => [l.type, l.command, l.hold, l.perViewer, l.cooldownSecs])), [['spotify', '!spotify', true, 1, 30], ['soundcloud', '!sc', true, 1, 30], ['jamendo', '!jam', true, 1, 30]]);
  assert.equal(S(L('spotify', { hold: false })).lanes[0].hold, true, 'approval cannot be switched off');
  const sp = s.lanes[0]; const q = fresh();
  assert.equal(Core.addEntry(q, sp, { user: 'ann', text: 'hello' }, 1000).reason, 'invalid');
  const r = Core.addEntry(q, sp, { user: 'ann', text: `https://open.spotify.com/track/${ID}?si=x` }, 1000);
  assert.deepEqual(j([r.ok, r.entry.prov, r.entry.pid, r.entry.held]), [true, 'spotify', ID, true]);
  assert.equal(Core.addEntry(q, sp, { user: 'ann', text: ID }, 2000).reason, 'viewer_cap');
  Core.markDone(q, q.entries[0].id, 3000);
  assert.equal(Core.addEntry(q, sp, { user: 'ann', text: ID }, 4000).reason, 'cooldown');
  assert.equal(Core.addEntry(q, sp, { user: 'ann', text: ID }, 31000).ok, true);
  const sc = s.lanes[1]; const q2 = fresh();
  assert.deepEqual(j(Core.addEntry(q2, sc, { user: 'bo', text: 'artist/track' }, 1).entry), { ...j(q2.entries[0]) });
  assert.equal(q2.entries[0].pid, 'artist/track');
  assert.equal(Core.addEntry(q2, sc, { user: 'cy', text: 'https://soundcloud.com/a/sets/b' }, 1).reason, 'invalid');
  const jm = s.lanes[2]; const q3 = fresh();
  assert.equal(Core.addEntry(q3, jm, { user: 'di', text: 'words only, no lookup result' }, 1).reason, 'invalid');
  const t = Core.addEntry(q3, jm, { user: 'di', track: TRACK }, 1);
  assert.deepEqual(j([t.ok, t.entry.text, t.entry.audio, t.entry.held, t.entry.pid]), [true, 'The Artist - Calm Waters', TRACK.audio, true, '1234567']);
});

test('smart !sr routing picks the provider from the input, only when such a lane exists', () => {
  const s = S(L('text'), L('songs'), L('youtube'), L('spotify'), L('soundcloud'), L('jamendo'));
  const r = (m) => { const x = Core.routeCommand(s, m); return x ? [x.lane.type, x.rest] : null; };
  assert.deepEqual(r(`!sr ${ID}`), ['spotify', ID]);
  assert.deepEqual(r(`!sr https://open.spotify.com/track/${ID}`)[0], 'spotify');
  assert.deepEqual(r('!sr https://soundcloud.com/a/b'), ['soundcloud', 'https://soundcloud.com/a/b']);
  assert.deepEqual(r('!sr soundcloud artist/track'), ['soundcloud', 'artist/track']);
  assert.deepEqual(r('!sr artist/track'), ['songs', 'artist/track'], 'bare artist/track needs the soundcloud word or a !sc lane');
  assert.deepEqual(r('!sr jamendo calm piano'), ['jamendo', 'calm piano']);
  assert.deepEqual(r('!sr dQw4w9WgXcQ'), ['youtube', 'dQw4w9WgXcQ']);
  assert.deepEqual(r('!sr Daft Punk - One More Time'), ['songs', 'Daft Punk - One More Time']);
  assert.deepEqual(r('!sr AC/DC - Thunderstruck'), ['songs', 'AC/DC - Thunderstruck'], 'a band name with a slash is not a SoundCloud track');
  assert.deepEqual(r('!spotify ' + ID), ['spotify', ID]);
  assert.deepEqual(r('!sc a/b'), ['soundcloud', 'a/b']);
  assert.deepEqual(r('!jam calm'), ['jamendo', 'calm']);
  const none = S(L('text'), L('songs'));
  assert.equal(Core.routeCommand(none, `!sr ${ID}`).lane.type, 'songs', 'no Spotify lane: stays an ordinary request');
  assert.equal(Core.routeCommand(none, '!sr soundcloud a/b').lane.type, 'songs');
});

test('hostile text: provider ids never carry markup; a poisoned save cannot put anything but a real id/path/audio host into an entry', () => {
  const evil = ['<img src=x onerror=alert(1)>', '"><svg/onload=alert(1)>', `${ID}"><script>`, 'javascript:alert(1)', '‮' + ID, ID + '\u0000'];
  for (const x of evil) {
    for (const type of ['spotify', 'soundcloud']) {
      const q = fresh(); const r = Core.addEntry(q, S(L(type)).lanes[0], { user: '<b>u</b>', text: x }, 1);
      if (r.ok) assert.match(r.entry.pid, type === 'spotify' ? /^[A-Za-z0-9]{22}$/ : /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/);
    }
  }
  const base = { id: 'e1', user: 'u', text: 't', status: 'open', joinedAt: 1, held: false };
  assert.equal(Core.sanitizeEntry({ ...base, prov: 'spotify', pid: '"><script>' }).prov, undefined);
  assert.equal(Core.sanitizeEntry({ ...base, prov: 'soundcloud', pid: 'a/b" onload="x' }).prov, undefined);
  assert.equal(Core.sanitizeEntry({ ...base, prov: 'jamendo', pid: '12', audio: 'https://evil.example/x' }).prov, undefined);
  assert.equal(Core.sanitizeEntry({ ...base, prov: 'nonsense', pid: ID }).prov, undefined);
  assert.equal(Core.sanitizeEntry({ ...base, prov: 'spotify', pid: ID }).pid, ID);
  assert.equal(Core.sanitizeEntry({ ...base, prov: 'jamendo', pid: '12', audio: TRACK.audio }).audio, TRACK.audio);
});
