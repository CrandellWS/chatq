// Headless Chrome: song requests (!sr), the Now Playing overlay (?view=nowplaying) and hostile chat text.
// The network is blocked by the Chrome helper, so YouTube/ytimg are never contacted (a blocked thumbnail load is expected and filtered).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChrome } from './helpers/chrome.mjs';
import { startStatic } from './helpers/static-server.mjs';

let chrome, web;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => { chrome = await launchChrome(); web = await startStatic(); });
after(async () => { if (chrome) await chrome.close(); if (web) await web.stop(); });

const songsLane = (o = {}) => ({ id: 'songs', name: 'Songs', command: '!sr', type: 'songs', open: true, ...o });
const noThumbNoise = (errs) => errs.filter((e) => !/ytimg|ERR_NAME_NOT_RESOLVED/i.test(e));
// A fresh shared profile page (isolated:false) with settings seeded, then reloaded so the page bootstrap (CSP) sees them.
async function seeded(lanes, extra = {}, query = '?test=1&admin=true') {
  const page = await chrome.newPage({ isolated: false });
  await page.goto(`${web.url}/index.html?test=1`);
  await page.eval(`localStorage.clear(), localStorage.setItem('chatqueue_settings', ${JSON.stringify(JSON.stringify({ v: 3, lanes, ...extra }))}), true`);
  page.exceptions.length = 0; page.logErrors.length = 0;
  await page.goto(`${web.url}/index.html${query}`);
  await page.waitFor("document.readyState === 'complete' && !!window.__chatqTest");
  return page;
}
const feed = (page, user, text) => page.eval(`__chatqTest.feed(${JSON.stringify(user)}, ${JSON.stringify(text)}), true`);
const queue = (page) => page.eval("JSON.stringify(__chatqTest.queue('songs').entries.map(e => e.user + ':' + e.text))").then(JSON.parse);
const txt = (page, sel) => page.eval(`document.querySelector(${JSON.stringify(sel)}).textContent`);

test('Now Playing overlay: current song, next 3, live updates when the streamer presses Done; limits via chat', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const admin = await seeded([songsLane({ cooldownSecs: 0, perViewer: 1 })]);
  const np = await chrome.newPage({ isolated: false });
  await np.goto(`${web.url}/index.html?test=1&view=nowplaying&lane=songs&bg=transparent`);
  await np.waitFor("!!window.__chatqTest && !document.getElementById('nowplaying').hidden");
  assert.equal(await txt(np, '#npTitle'), 'Nothing queued yet');
  assert.match(await txt(np, '#npBy'), /!sr artist - title/);
  assert.equal(await np.eval("getComputedStyle(document.body).backgroundColor"), 'rgba(0, 0, 0, 0)', 'transparent page for OBS');
  // chat -> lane (typed on the Now Playing page, which is a chat host like the queue overlay)
  await feed(np, 'ann', '!sr Queen - Bohemian Rhapsody');
  await feed(np, 'ann', '!sr Second - Request');       // over the per-viewer limit: ignored
  await feed(np, 'bo', '!SR Daft Punk - One More Time');
  await feed(np, 'cy', '!sr Just A Title');
  await feed(np, 'di', '!sr Abba - Waterloo');
  await feed(np, 'ed', '!sr Ed - Fifth');
  await feed(np, 'fy', '!q not a song');               // another command: not in this lane
  await np.waitFor("document.getElementById('npTitle').textContent === 'Bohemian Rhapsody'");
  assert.equal(await txt(np, '#npArtist'), 'Queen');
  assert.equal(await txt(np, '#npBy'), 'requested by ann');
  assert.deepEqual(await queue(np), ['ann:Queen - Bohemian Rhapsody', 'bo:Daft Punk - One More Time', 'cy:Just A Title', 'di:Abba - Waterloo', 'ed:Ed - Fifth']);
  const nextRows = () => np.eval("JSON.stringify([...document.querySelectorAll('#npNext .np-row:not(.leave)')].map(r => r.querySelector('.np-rtitle').textContent + '|' + r.querySelector('.np-rby').textContent))").then(JSON.parse);
  assert.deepEqual(await nextRows(), ['Daft Punk - One More Time|bo', 'Just A Title|cy', 'Abba - Waterloo|di'], 'exactly the next 3');
  assert.equal(await np.eval("document.getElementById('npCard').classList.contains('shown')"), true);
  // the streamer advances in the admin page (same browser = same storage): the overlay follows
  await admin.waitFor("document.querySelectorAll('#list .row').length === 5");
  await admin.eval("document.querySelector('#list .row [data-act=done]').click(), true");
  await np.waitFor("document.getElementById('npTitle').textContent === 'One More Time'");
  assert.equal(await txt(np, '#npArtist'), 'Daft Punk');
  await np.waitFor("document.querySelectorAll('#npNext .np-row:not(.leave)').length === 3");
  assert.deepEqual(await nextRows(), ['Just A Title|cy', 'Abba - Waterloo|di', 'Ed - Fifth|ed']);
  // ann finished, so ann can request again
  await feed(np, 'ann', '!sr Again - Please');
  assert.equal(await np.eval("__chatqTest.queue('songs').entries.filter(e => e.user === 'ann' && e.status === 'open').length"), 1, 'ann finished, so ann can request again');
  assert.deepEqual([...np.exceptions, ...admin.exceptions], []);
  assert.deepEqual(noThumbNoise([...np.logErrors, ...admin.logErrors]), []);
  await np.close(); await admin.close();
});

test('cooldown through the page: a second request inside the cooldown is ignored, even after the first was played', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await seeded([songsLane({ cooldownSecs: 30, perViewer: 3 })]);
  await feed(page, 'ann', '!sr A - One');
  await feed(page, 'ann', '!sr A - Two');
  assert.deepEqual(await queue(page), ['ann:A - One']);
  await page.eval("document.querySelector('#list .row [data-act=done]').click(), true");
  await feed(page, 'ann', '!sr A - Three');
  assert.deepEqual(await queue(page), ['ann:A - One'], 'still cooling down after Done');
  await feed(page, 'bo', '!sr B - One');
  assert.equal((await queue(page)).length, 2);
  assert.deepEqual(page.exceptions, []);
  await page.close();
});

test('hostile chat text and usernames are only ever text: nothing is parsed as HTML, no script runs', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const admin = await seeded([songsLane({ cooldownSecs: 0, perViewer: 5 })]);
  const np = await chrome.newPage({ isolated: false });
  await np.goto(`${web.url}/index.html?test=1&view=nowplaying&lane=songs`);
  await np.waitFor("!!window.__chatqTest");
  const ov = await chrome.newPage({ isolated: false });
  await ov.goto(`${web.url}/index.html?test=1&admin=false&lane=songs`);
  await ov.waitFor("!!window.__chatqTest");
  const scripts = await np.eval('document.scripts.length');
  const evil = [
    ['<img src=x onerror=window.__pwn=1>', '<img src=x onerror=window.__pwn=1> - <script>window.__pwn=2</script>'],
    ['"><svg/onload=window.__pwn=3>', '<svg onload=window.__pwn=4> - "><iframe src=javascript:window.__pwn=5>'],
    ['<b>bold</b>', "'';!--\"<XSS>=&{()}"],
    ['‮evil‬', '‮txet - ‭noitcnuf'],
  ];
  for (const [u, s] of evil) await feed(np, u, '!sr ' + s);
  await np.waitFor("document.getElementById('npTitle').textContent.length > 0 && document.getElementById('npTitle').textContent !== 'Nothing queued yet'");
  await sleep(300);
  for (const page of [np, ov, admin]) {
    assert.equal(await page.eval('window.__pwn'), undefined, 'no payload executed');
    assert.equal(await page.eval("document.querySelectorAll('#list img, #list svg, #list iframe, #list b, #npCard img[src=x], #npCard svg, #npCard iframe, #npCard b, #ovLanes img, #ovLanes svg, #ovLanes iframe, #ovLanes b, iframe, svg[onload], img[src=x]').length"), 0, 'no element was created from chat text');
    assert.equal(await page.eval('document.scripts.length'), scripts, 'no script element added');
  }
  assert.equal(await txt(np, '#npArtist'), '<img src=x onerror=window.__pwn=1>', 'shown literally');
  assert.equal(await txt(np, '#npTitle'), '<script>window.__pwn=2</script>');
  assert.match(await np.eval("[...document.querySelectorAll('#npNext .np-rby')].map(n => n.textContent).join('|')"), /<b>bold<\/b>/, 'a hostile username is plain text too');
  assert.match(await ov.eval("document.getElementById('ovLanes').textContent"), /<img src=x/, 'queue overlay shows it as text as well');
  await admin.waitFor("document.querySelectorAll('#list .row').length === 4");
  assert.match(await admin.eval("document.querySelector('#list .text').textContent"), /<img src=x/);
  assert.equal(await admin.eval("document.querySelectorAll('#list img').length"), 0);
  for (const page of [np, ov, admin]) { assert.deepEqual(page.exceptions, []); assert.deepEqual(noThumbNoise(page.logErrors), []); await page.close(); }
});

test('a video id in a song request: thumbnail from the validated id only; CSP gains ONLY the thumbnail host; link to a YouTube lane when one exists', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await seeded([songsLane({ cooldownSecs: 0, perViewer: 5 })]);
  const csp = await page.eval("document.querySelector('meta[http-equiv=Content-Security-Policy]').content");
  assert.equal(csp, "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https://kick.com wss://ws-us2.pusher.com; img-src data: https://i.ytimg.com; base-uri 'none'; form-action 'none'");
  assert.equal(await page.eval('window.__chatqYt'), false, 'no YouTube player allowed for a songs-only page');
  const np = await chrome.newPage({ isolated: false });
  await np.goto(`${web.url}/index.html?test=1&view=nowplaying&lane=songs`);
  await np.waitFor("!!window.__chatqTest");
  await feed(np, 'ann', '!sr dQw4w9WgXcQ');
  await feed(np, 'bo', '!sr Radioactive');
  await feed(np, 'cy', '!sr "><img src=x>');
  await np.waitFor("document.getElementById('npTitle').textContent === 'YouTube video dQw4w9WgXcQ'");
  assert.equal(await np.eval("document.querySelectorAll('img').length"), 0, 'song lane: text only, no viewer-chosen thumbnail on stream');
  assert.equal(await txt(np, '#npTitle'), 'YouTube video dQw4w9WgXcQ');
  assert.deepEqual(await np.eval("JSON.stringify(__chatqTest.queue('songs').entries.map(e => e.vid))").then(JSON.parse), ['dQw4w9WgXcQ', '', '']);
  await np.close(); await page.close();
  // with a YouTube lane the request goes there instead (and gets that lane's rules)
  const p2 = await seeded([songsLane(), { id: 'vids', name: 'Vids', command: '!yt', type: 'youtube', open: true, hold: true }]);
  await feed(p2, 'ann', '!sr dQw4w9WgXcQ');
  await feed(p2, 'bo', '!sr Some - Song');
  assert.deepEqual(await p2.eval("JSON.stringify([__chatqTest.queue('vids').entries.map(e => e.vid + ':' + e.held), __chatqTest.queue('songs').entries.map(e => e.text)])").then(JSON.parse), [['dQw4w9WgXcQ:true'], ['Some - Song']]);
  assert.deepEqual(p2.exceptions, []);
  await p2.close();
});

test('!song pops the card for a few seconds (pop=1), never changes the queue, and a held request is never shown', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const np = await seeded([songsLane({ cooldownSecs: 0 })], { nowCmd: '!song', nowSecs: 2 }, '?test=1&view=nowplaying&lane=songs&pop=1');
  await feed(np, 'ann', '!sr Queen - Bohemian Rhapsody');
  await np.waitFor("document.getElementById('npTitle').textContent === 'Bohemian Rhapsody'");
  const shown = () => np.eval("document.getElementById('npCard').classList.contains('shown')");
  assert.equal(await shown(), false, 'hidden until asked');
  await feed(np, 'bo', '!song');
  await np.waitFor("document.getElementById('npCard').classList.contains('shown')", 2000);
  assert.equal((await queue(np)).length, 1, '!song is not a request');
  await np.waitFor("!document.getElementById('npCard').classList.contains('shown')", 5000);
  await feed(np, 'cy', '!SONG');
  assert.equal(await np.eval("document.getElementById('npCard').classList.contains('shown')"), true, 'case-insensitive');
  // the page never posts: no relay, no network at all
  assert.deepEqual(np.exceptions, []); assert.deepEqual(noThumbNoise(np.logErrors), []);
  await np.close();
  // held entries (a YouTube lane waiting for approval) stay off the stream
  const hv = await seeded([{ id: 'vids', name: 'Vids', command: '!yt', type: 'youtube', open: true, hold: true }], {}, '?test=1&view=nowplaying&lane=vids&yt=1');
  await feed(hv, 'ann', '!yt dQw4w9WgXcQ');
  await sleep(200);
  assert.equal(await txt(hv, '#npTitle'), 'Nothing queued yet');
  await hv.close();
});

test('URL parameters configure the song lane and the !song command (same pattern as cmd/text/max); settings UI edits them', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await chrome.newPage({ isolated: true });
  await page.goto(`${web.url}/index.html?test=1&channel=x&sr=!request&srmax=2&srcool=7&song=!now&songsecs=5`);
  await page.waitFor("!!window.__chatqTest");
  const lanes = await page.eval('JSON.stringify(__chatqTest.lanes())').then(JSON.parse);
  const sl = lanes.find((l) => l.type === 'songs');
  assert.deepEqual([sl.command, sl.perViewer, sl.cooldownSecs], ['!request', 2, 7]);
  assert.equal(lanes[0].command, '!q', '!q still works next to it');
  await feed(page, 'ann', '!q hello'); await feed(page, 'ann', '!request A - B');
  assert.equal(await page.eval("__chatqTest.queue('main').entries.length"), 1);
  assert.equal(await page.eval(`__chatqTest.queue(${JSON.stringify(sl.id)}).entries.length`), 1);
  // settings UI
  assert.equal(await page.eval("document.getElementById('setNowCmd').value"), '!now');
  assert.equal(await page.eval("document.getElementById('setNowSecs').value"), '5');
  const u = await page.eval("document.getElementById('nowUrl').value");
  assert.match(u, /view=nowplaying/); assert.match(u, /sr=%21request/); assert.match(u, /song=%21now/);
  assert.match(await page.eval("document.getElementById('overlayUrl').value"), /sr=%21request&srmax=2&srcool=7/);
  assert.equal(await page.eval(`document.querySelector('#lane_${sl.id}_cooldownSecs').value`), '7');
  await page.eval(`(() => { const i = document.querySelector('#lane_${sl.id}_cooldownSecs'); i.value = '0'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  assert.equal(await page.eval(`__chatqTest.lanes().find(l => l.type === 'songs').cooldownSecs`), 0);
  await page.eval("(() => { const i = document.getElementById('setNowCmd'); i.value = '!request'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  assert.match(await page.eval("document.getElementById('setNowErr').textContent"), /already/, 'cannot reuse a lane command');
  // the add-lane form offers the new type
  assert.equal(await page.eval("[...document.getElementById('laneAddType').options].some(o => o.value === 'songs')"), true);
  assert.deepEqual(page.exceptions, []);
  await page.close();
});

test('learn page and links: learn.html loads with 0 console errors under the same strict CSP, and the app links to it', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await chrome.newPage({ isolated: true });
  await page.goto(`${web.url}/index.html?test=1`);
  assert.equal(await page.eval("!!document.querySelector('a[href=\"learn.html\"]')"), true);
  await page.goto(`${web.url}/learn.html`);
  await page.waitFor("document.readyState === 'complete'");
  assert.deepEqual(page.exceptions, []); assert.deepEqual(page.logErrors, []);
  assert.equal(await page.eval("document.querySelectorAll('script').length"), 0, 'a learn page needs no JavaScript');
  assert.equal(await page.eval("document.querySelectorAll('.exercise').length"), 3);
  assert.equal(await page.eval("document.querySelectorAll('.prompt').length"), 3);
  await page.close();
});
