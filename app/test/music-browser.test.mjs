// Headless Chrome: Spotify / SoundCloud / Jamendo lanes. The approval gate in the player path, exact embed addresses, CSP, hostile text,
// URL parameters. The network is blocked by the Chrome helper (no provider is ever contacted); the Jamendo API is replaced by a stub.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChrome } from './helpers/chrome.mjs';
import { startStatic } from './helpers/static-server.mjs';

let chrome, web;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => { chrome = await launchChrome(); web = await startStatic(); });
after(async () => { if (chrome) await chrome.close(); if (web) await web.stop(); });

const ID = '4uLU6hMCjMI75M1A2tKUQC';
const lane = (type, command, o = {}) => ({ id: type, name: type, command, type, open: true, cooldownSecs: 0, ...o });
const LANES = [lane('spotify', '!spotify'), lane('soundcloud', '!sc'), lane('jamendo', '!jam')];
// only the provider load failures of the blocked network are expected
const quiet = (errs) => errs.filter((e) => !/ERR_NAME_NOT_RESOLVED|ERR_BLOCKED|spotify|soundcloud|jamendo/i.test(e));
async function seeded(lanes, { extra = {}, local = {}, query = '?test=1&admin=true' } = {}) {
  const page = await chrome.newPage({ isolated: false });
  await page.goto(`${web.url}/index.html?test=1`);
  await page.eval(`(() => { localStorage.clear(); localStorage.setItem('chatqueue_settings', ${JSON.stringify(JSON.stringify({ v: 3, lanes, ...extra }))}); localStorage.setItem('chatqueue_musiclocal', ${JSON.stringify(JSON.stringify(local))}); return true; })()`);
  page.exceptions.length = 0; page.logErrors.length = 0;
  await page.goto(`${web.url}/index.html${query}`);
  await page.waitFor("document.readyState === 'complete' && !!window.__chatqTest");
  return page;
}
const feed = (p, u, t) => p.eval(`__chatqTest.feed(${JSON.stringify(u)}, ${JSON.stringify(t)}), true`);
const csp = (p) => p.eval("document.querySelector('meta[http-equiv=Content-Security-Policy]').content");
const entries = (p, id) => p.eval(`JSON.stringify(__chatqTest.queue(${JSON.stringify(id)}).entries.map(e => ({ u: e.user, t: e.text, held: e.held, st: e.status, prov: e.prov, pid: e.pid })))`).then(JSON.parse);

test('CSP: each provider lane adds only its own hosts; nothing without one', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const base = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https://kick.com wss://ws-us2.pusher.com";
  const cases = [
    [[lane('spotify', '!spotify')], `${base}; frame-src https://open.spotify.com; img-src data:; base-uri 'none'; form-action 'none'`],
    [[lane('soundcloud', '!sc')], `${base}; frame-src https://w.soundcloud.com; img-src data:; base-uri 'none'; form-action 'none'`],
    [[lane('jamendo', '!jam')], `${base} https://api.jamendo.com; img-src data:; media-src https://prod-1.storage.jamendo.com; base-uri 'none'; form-action 'none'`],
    [LANES, `${base} https://api.jamendo.com; frame-src https://open.spotify.com https://w.soundcloud.com; img-src data:; media-src https://prod-1.storage.jamendo.com; base-uri 'none'; form-action 'none'`],
    [[{ id: 'main', name: 'Queue', command: '!q', type: 'text', open: true }], `${base}; img-src data:; base-uri 'none'; form-action 'none'`],
  ];
  for (const [lanes, want] of cases) { const p = await seeded(lanes); assert.equal(await csp(p), want); assert.deepEqual(p.exceptions, []); await p.close(); }
  const p = await seeded([lane('spotify', '!spotify'), { id: 'yt', name: 'yt', command: '!yt', type: 'youtube', open: true }]);
  assert.equal(await csp(p), `${base.replace("'unsafe-inline'; style", "'unsafe-inline' https://www.youtube.com; style")}; frame-src https://www.youtube-nocookie.com https://www.youtube.com https://open.spotify.com; img-src data: https://i.ytimg.com; base-uri 'none'; form-action 'none'`);
  await p.close();
});

test('approval gate: nothing is embedded or shown on stream until the streamer approves; then exact embed addresses; Done removes it', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const admin = await seeded(LANES, { local: { spotify: true, soundcloud: true } });
  const ov = await chrome.newPage({ isolated: false });
  await ov.goto(`${web.url}/index.html?test=1&admin=false&lane=spotify&player=1&bg=transparent`);
  await ov.waitFor("!!window.__chatqTest");
  await feed(admin, 'ann', `!spotify https://open.spotify.com/track/${ID}?si=zz`);
  await feed(admin, 'bo', '!sc https://soundcloud.com/some-artist/cool-track');
  await feed(admin, 'cy', '!sc artist/short-form');            // 1 viewer limit is per viewer, a different viewer is fine
  await feed(admin, 'di', '!spotify not an id');               // ignored
  assert.deepEqual((await entries(admin, 'spotify')).map((e) => [e.u, e.held, e.pid]), [['ann', true, ID]]);
  assert.deepEqual((await entries(admin, 'soundcloud')).map((e) => [e.u, e.held, e.pid]), [['bo', true, 'some-artist/cool-track'], ['cy', true, 'artist/short-form']]);
  await sleep(400);
  for (const p of [admin, ov]) assert.equal(await p.eval("document.querySelectorAll('iframe, audio').length"), 0, 'no player of any kind before approval');
  assert.equal(await ov.eval("document.querySelectorAll('.ov-row').length"), 0, 'a held request is not listed on the stream overlay');
  assert.match(await admin.eval("document.getElementById('musicPlayers').textContent"), /waiting for your approval/);
  // approve the Spotify one (the admin page lists the current lane: switch to it)
  await admin.eval("document.querySelector('#laneTabs button[data-lane=spotify]').click(), true");
  await admin.waitFor("document.querySelectorAll('#list .row').length === 1");
  assert.equal(await admin.eval("document.querySelector('#list .row [data-act=approve]').hidden"), false);
  await admin.eval("document.querySelector('#list .row [data-act=approve]').click(), true");
  const spSrc = `https://open.spotify.com/embed/track/${ID}`;
  await admin.waitFor("document.querySelectorAll('#musicPlayers iframe').length === 1");
  assert.equal(await admin.eval("document.querySelector('#musicPlayers iframe').src"), spSrc);
  await ov.waitFor("document.querySelectorAll('.ov-music iframe').length === 1");
  assert.equal(await ov.eval("document.querySelector('.ov-music iframe').src"), spSrc);
  assert.equal(await ov.eval("document.querySelectorAll('.ov-row').length"), 1, 'approved: listed');
  // SoundCloud: approve the first only: exactly that one is embedded
  await admin.eval("document.querySelector('#laneTabs button[data-lane=soundcloud]').click(), true");
  await admin.waitFor("document.querySelectorAll('#list .row').length === 2");
  await admin.eval("document.querySelectorAll('#list .row [data-act=approve]')[0].click(), true");
  await admin.waitFor("document.querySelectorAll('#musicPlayers iframe').length === 2");
  const srcs = await admin.eval("JSON.stringify([...document.querySelectorAll('#musicPlayers iframe')].map(f => f.src))").then(JSON.parse);
  assert.deepEqual(srcs, [spSrc, 'https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fsome-artist%2Fcool-track&auto_play=true&hide_related=true&show_comments=false&visual=false']);
  // the player redraws without rebuilding the frame (no restart on re-render)
  await admin.eval("window.__f = document.querySelector('#musicPlayers iframe'), true");
  await feed(admin, 'ed', '!sc more/stuff');
  await sleep(300);
  assert.equal(await admin.eval("window.__f === document.querySelector('#musicPlayers iframe')"), true);
  // Done on the spotify track ends it; the next unapproved one never starts by itself
  await admin.eval("document.querySelector('#laneTabs button[data-lane=soundcloud]').click(), true");
  await admin.eval("document.querySelector('#list .row [data-act=done]').click(), true");
  await admin.waitFor("document.querySelectorAll('#musicPlayers iframe').length === 1", 5000);
  await sleep(300);
  assert.equal(await admin.eval("document.querySelectorAll('#musicPlayers iframe').length"), 1, 'the next request waits for approval');
  for (const p of [admin, ov]) { assert.deepEqual(p.exceptions, []); assert.deepEqual(quiet(p.logErrors), []); await p.close(); }
});

test('even a poisoned save with held:false cannot embed an invalid id; hostile text is only text', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await seeded(LANES, { local: { spotify: true, soundcloud: true } });
  const e = (id, o) => ({ id, user: 'u' + id, text: 't', status: 'open', joinedAt: 1, held: false, ...o });
  await page.eval(`localStorage.setItem('chatqueue_queues', JSON.stringify({ v: 3, lanes: { spotify: { entries: [${JSON.stringify(e('a', { prov: 'spotify', pid: '"><script>window.__pwn=1</script>' }))}] }, soundcloud: { entries: [${JSON.stringify(e('b', { prov: 'soundcloud', pid: 'x/y" onload="window.__pwn=2' }))}] } } })), true`);
  await page.goto(`${web.url}/index.html?test=1&admin=true`);
  await page.waitFor("!!window.__chatqTest");
  await sleep(300);
  assert.equal(await page.eval("document.querySelectorAll('#musicPlayers iframe').length"), 0);
  assert.equal(await page.eval('window.__pwn'), undefined);
  // hostile chat text for the lanes: stays text
  await feed(page, '<img src=x onerror=window.__pwn=3>', '!sc <img src=x onerror=window.__pwn=4>/b');
  await feed(page, '<b>x</b>', `!spotify ${ID}<script>window.__pwn=5</script>`);
  await sleep(300);
  assert.equal(await page.eval('window.__pwn'), undefined);
  assert.equal(await page.eval("document.querySelectorAll('#list img, #list b, #list script, #musicPlayers script, iframe').length"), 0);
  assert.deepEqual(page.exceptions, []); assert.deepEqual(quiet(page.logErrors), []);
  await page.close();
});

test('Jamendo: needs the streamer\'s own key; search words are encoded; top result queued HELD; audio plays only after approval; bad answers ignored', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await seeded([lane('jamendo', '!jam')], { local: { jamendo: true } });
  await page.eval(`window.__urls = []; window.__resp = null; __chatqTest.setJamendoFetch((u) => { window.__urls.push(u); return Promise.resolve(window.__resp); }); window.__aud = []; new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n.tagName === 'AUDIO') window.__aud.push(n.getAttribute('src')); }))).observe(document.body, { childList: true, subtree: true }); true`);
  const good = { headers: { status: 'success' }, results: [{ id: '1234567', name: '<img src=x onerror=window.__pwn=1> Calm', artist_name: 'The Artist', audio: 'https://prod-1.storage.jamendo.com/?trackid=1234567&format=mp32' }] };
  await page.eval(`window.__resp = ${JSON.stringify(good)}, true`);
  await feed(page, 'ann', '!jam calm piano');
  await sleep(300);
  assert.deepEqual(await page.eval('window.__urls'), [], 'no key: Jamendo is never called');
  assert.match(await page.eval("document.getElementById('notice').textContent"), /Jamendo client_id/);
  // the streamer pastes their own key in Settings
  await page.eval("(() => { const i = document.getElementById('setJamId'); i.value = 'abcd1234'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  await page.waitFor("__chatqTest.lanes().length === 1 && document.getElementById('setJamId').value === 'abcd1234'");
  assert.equal(await page.eval("document.getElementById('setJamId').type"), 'password');
  await feed(page, 'ann', '!jam calm & "piano" <b>');
  await page.waitFor("window.__urls.length === 1");
  assert.equal((await page.eval('window.__urls'))[0], 'https://api.jamendo.com/v3.0/tracks/?client_id=abcd1234&format=json&limit=1&audioformat=mp32&search=calm%20%26%20%22piano%22%20%3Cb%3E');
  await page.waitFor("__chatqTest.queue('jamendo').entries.length === 1");
  const en = (await entries(page, 'jamendo'))[0];
  assert.deepEqual([en.held, en.prov, en.pid], [true, 'jamendo', '1234567']);
  await feed(page, 'ann', '!jam second');                      // per-viewer limit: no extra lookup
  await sleep(200);
  assert.equal((await page.eval('window.__urls')).length, 1);
  assert.deepEqual(await page.eval('window.__aud'), [], 'not approved: no audio element');
  assert.equal(await page.eval("document.querySelectorAll('audio').length"), 0);
  assert.match(await page.eval("document.querySelector('#list .text').textContent"), /^The Artist - <img src=x onerror=window\.__pwn=1> Calm$/);
  assert.equal(await page.eval("document.querySelectorAll('#list img').length"), 0);
  await page.eval("document.querySelector('#list .row [data-act=approve]').click(), true");
  await page.waitFor("window.__aud.length === 1");
  assert.equal((await page.eval('window.__aud'))[0], 'https://prod-1.storage.jamendo.com/?trackid=1234567&format=mp32');
  assert.equal(await page.eval('window.__pwn'), undefined);
  // (the blocked network makes the audio fail at once, which marks the entry done: that is the "bad track" path)
  await page.waitFor("__chatqTest.queue('jamendo').entries[0].status === 'done'", 8000);
  // hostile answers are dropped: wrong host, bad id, nothing
  for (const bad of [{ results: [{ ...good.results[0], audio: 'https://evil.example/a.mp3' }] }, { results: [{ ...good.results[0], id: 'x;1' }] }, { results: [] }, null, 'oops']) {
    await page.eval(`window.__resp = ${JSON.stringify(bad)}, true`);
    await feed(page, 'bo' + Math.random().toString(36).slice(2, 5), '!jam anything');
    await sleep(150);
  }
  assert.equal((await entries(page, 'jamendo')).filter((x) => x.st === 'open').length, 0);
  assert.deepEqual(page.exceptions, []); assert.deepEqual(quiet(page.logErrors), []);
  await page.close();
});

test('smart !sr and URL parameters: provider lanes are created from ?spotify= ?sc= ?jam=; !sr routes by content; reload notice when a lane was added after load', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await chrome.newPage({ isolated: true });
  await page.goto(`${web.url}/index.html?test=1&channel=x&sr=!sr&spotify=!spot&sc=&jam=!j`);
  await page.waitFor("!!window.__chatqTest");
  const lanes = await page.eval('JSON.stringify(__chatqTest.lanes())').then(JSON.parse);
  assert.deepEqual(lanes.filter((l) => l.type !== 'text').map((l) => [l.type, l.command]), [['songs', '!sr'], ['spotify', '!spot'], ['soundcloud', '!sc'], ['jamendo', '!j']]);
  assert.equal(await csp(page), "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https://kick.com wss://ws-us2.pusher.com https://api.jamendo.com; frame-src https://open.spotify.com https://w.soundcloud.com; img-src data: https://i.ytimg.com; media-src https://prod-1.storage.jamendo.com; base-uri 'none'; form-action 'none'");
  await feed(page, 'ann', `!sr https://open.spotify.com/track/${ID}`);
  await feed(page, 'bo', '!sr soundcloud artist/track');
  await feed(page, 'cy', '!sr Daft Punk - One More Time');
  assert.deepEqual(await page.eval("JSON.stringify(['spotify','soundcloud','songs'].map(id => __chatqTest.lanes().find(l => l.type === id).id).map(id => __chatqTest.queue(id).entries.map(e => e.user)))").then(JSON.parse), [['ann'], ['bo'], ['cy']]);
  // the overlay/dock URLs carry the provider commands
  const ov = await page.eval("document.getElementById('overlayUrl').value");
  assert.match(ov, /spotify=%21spot/); assert.match(ov, /sc=%21sc/); assert.match(ov, /jam=%21j/);
  assert.deepEqual(page.exceptions, []); assert.deepEqual(quiet(page.logErrors), []);
  await page.close();
  // adding a provider lane to an already-open page: the page says it must be reloaded (a CSP cannot change after load)
  const p2 = await chrome.newPage({ isolated: true });
  await p2.goto(`${web.url}/index.html?test=1`);
  await p2.waitFor("!!window.__chatqTest");
  await p2.eval("(() => { document.getElementById('laneAddType').value = 'spotify'; document.getElementById('laneAddForm').requestSubmit(); return true; })()");
  await p2.waitFor("__chatqTest.lanes().some(l => l.type === 'spotify')");
  await p2.waitFor("/spotify lane exists/.test(document.getElementById('notice').textContent)");
  assert.equal(await p2.eval("document.getElementById('laneAddType').querySelectorAll('option').length"), 6);
  await p2.close();
});
