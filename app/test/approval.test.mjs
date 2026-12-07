// Binding rule: nothing plays (or shows on stream) without the streamer's explicit approval.
// Reproduces both paths from the 2026-12-07 review (B1, S1) plus the Unicode name-variant bypass (S2).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChrome } from './helpers/chrome.mjs';
import { startStatic } from './helpers/static-server.mjs';
import { load } from './helpers/load.mjs';

const ctx = load(['replies.js', 'core.js', 'youtube.js']);
const Core = ctx.ChatQueueCore;
const ID = 'dQw4w9WgXcQ';
let chrome, web;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => { chrome = await launchChrome(); web = await startStatic(); });
after(async () => { if (chrome) await chrome.close(); if (web) await web.stop(); });

// Page with seeded settings (like the Add-lane form makes them: NO hold field), opened as an OBS overlay.
async function overlayPage(lanes, query) {
  const page = await chrome.newPage({ isolated: false });
  await page.goto(`${web.url}/index.html?test=1`);
  await page.eval(`localStorage.clear(), localStorage.setItem('chatqueue_settings', ${JSON.stringify(JSON.stringify({ v: 3, lanes }))}), true`);
  page.exceptions.length = 0; page.logErrors.length = 0;
  await page.goto(`${web.url}/index.html${query}`);
  await page.waitFor("document.readyState === 'complete' && !!window.__chatqTest");
  return page;
}
const feed = (p, u, t) => p.eval(`__chatqTest.feed(${JSON.stringify(u)}, ${JSON.stringify(t)}), true`);
const ent = (p, lane) => p.eval(`JSON.stringify(__chatqTest.queue('${lane}').entries.map(e => ({ held: e.held, approved: e.approved, started: e.started })))`).then(JSON.parse);
const frames = (p) => p.eval('__chatqTest.frames().filter(Boolean).length');

for (const [name, stored] of [['a lane saved without hold (B1 path 1)', {}], ['a stored hold:false', { hold: false }]]) {
  test(`B1: overlay player=1, viewer posts !yt <id> on ${name}: held, never plays`, async (t) => {
    if (!chrome) return t.skip('NOT RUN: no Chrome');
    const lane = { id: 'vids', name: 'Vids', command: '!yt', type: 'youtube', open: true, ...stored };
    const ov = await overlayPage([lane], '?test=1&admin=false&lane=vids&player=1&yt=1&channel=x&bg=transparent');
    await feed(ov, 'rando', '!yt ' + ID);
    await sleep(2500);
    assert.deepEqual(await ent(ov, 'vids'), [{ held: true, approved: false, started: false }]);
    assert.equal(await frames(ov), 0, 'no player frame without approval');
    assert.equal(await ov.eval("document.querySelectorAll('.ov-row').length"), 0, 'S1: nothing of it on the overlay');
    assert.equal(await ov.eval("document.querySelectorAll('.ov-row img, img.othumb').length"), 0);
    assert.ok(!(await ov.eval("document.getElementById('overlay').textContent")).includes('rando'), 'S1: no username on stream');
    await ov.close();
  });
}

test('B1 path 2: !sr <id> with a YouTube lane routes there, held, never plays (songs cooldown irrelevant)', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const lanes = [{ id: 'songs', name: 'Songs', command: '!sr', type: 'songs', open: true },
    { id: 'vids', name: 'Vids', command: '!yt', type: 'youtube', open: true, hold: false, playInOverlay: true }];
  const ov = await overlayPage(lanes, '?test=1&admin=false&lane=vids&player=1&yt=1&channel=x&bg=transparent');
  await feed(ov, 'rando', '!sr ' + ID);
  await sleep(2500);
  assert.deepEqual(await ent(ov, 'vids'), [{ held: true, approved: false, started: false }]);
  assert.equal(await frames(ov), 0);
  assert.equal(await ov.eval("document.querySelectorAll('.ov-row').length"), 0);
  await ov.close();
});

test('the admin dock still lists held requests, and Approve makes the overlay player start', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const lane = { id: 'vids', name: 'Vids', command: '!yt', type: 'youtube', open: true };
  const adm = await overlayPage([lane], '?test=1&admin=true&yt=1');
  await feed(adm, 'rando', '!yt ' + ID);
  await adm.waitFor("document.querySelector('#list [data-act=approve]:not([hidden])')");
  assert.equal(await frames(adm), 0);
  await adm.eval("document.querySelector('#list [data-act=approve]').click(), true");
  assert.deepEqual((await ent(adm, 'vids'))[0].approved, true);
  await adm.close();
});

test('player path: a stored hold:false / hand-edited held:false without approval still never plays', () => {
  const Y = ctx.ChatQYouTube;
  const lane = Core.sanitizeLane({ id: 'v', name: 'v', command: '!yt', type: 'youtube', hold: false });
  assert.equal(lane.hold, true);
  const q = Core.sanitizeQueue({ entries: [{ id: 'a', user: 'x', text: ID, vid: ID, status: 'open', held: false, joinedAt: 1 }] });
  const loads = [];
  const ctl = Y.createPlayQueue({ player: { load: (v) => loads.push(v), play() {}, pause() {}, stop() {}, time: () => 0, setVolume() {} },
    lane: () => ({ ...lane, hold: false }), now: () => 1, open: () => Core.openEntries(q), markDone() {}, remove() {}, markStarted() {}, persist() {}, autoplay: true });
  ctl.sync(); assert.deepEqual(loads, []);
  assert.equal(ctl.restore({ id: 'a', t: 3 }), false);
  q.entries[0].approved = true; ctl.sync(); assert.deepEqual(loads, [ID]);
});

test('stored queues from before the fix: unapproved YouTube entries come back held; hand-added ones stay approved', () => {
  const lanes = [Core.sanitizeLane({ id: 'v', name: 'v', command: '!yt', type: 'youtube' })];
  const raw = { v: 3, lanes: { v: { entries: [
    { id: 'a', user: 'x', vid: ID, text: ID, status: 'open', held: false, src: 'chat' },
    { id: 'b', user: 'me', vid: ID, text: ID, status: 'open', held: false, src: 'manual' }] } } };
  const q = Core.sanitizeQueues(raw, lanes).v;
  assert.deepEqual(JSON.parse(JSON.stringify(q.entries.map((e) => [e.held, Core.isApproved(e)]))), [[true, false], [false, true]]);
});

test('streamer add-by-hand is pre-approved; chat is not', () => {
  const lane = Core.sanitizeLane({ id: 'v', name: 'v', command: '!yt', type: 'youtube' });
  const q = Core.sanitizeQueue(null);
  assert.equal(Core.isApproved(Core.addEntry(q, lane, { user: 'a', text: ID }, 1).entry), false);
  assert.equal(Core.isApproved(Core.addEntry(q, lane, { user: 'me', text: 'bbbbbbbbbbb', manual: true }, 2).entry), true);
});

test('S2: Unicode name variants share one per-viewer limit (songs, YouTube and text lanes)', () => {
  const Z = (c) => 'Sam' + String.fromCharCode(c);
  const variants = ['Sam', 'sam', 'SAM', Z(0x200B), Z(0x200C), Z(0x200D), Z(0x2060), Z(0xAD), Z(0x3164), Z(0xFE0F), Z(0x34F), Z(0x180E), Z(0xFEFF),
    'ＳＡＭ', 'Ѕаm', 'Sаm', 'Sа​m', 'Sam\u{E0041}', 'Sám', 'Ṡam'.replace('Ṡ', 'S')];
  const songs = Core.sanitizeLane({ id: 's', name: 's', command: '!sr', type: 'songs', cooldownSecs: 0, perViewer: 1 });
  const q = Core.sanitizeQueue(null);
  let added = 0;
  variants.forEach((u, i) => { if (Core.addEntry(q, songs, { user: u, text: 'Song ' + i }, 1000 + i).ok) added++; });
  assert.equal(added, 1, 'songs lane: one viewer, one request');
  const vl = Core.sanitizeLane({ id: 'v', name: 'v', command: '!yt', type: 'youtube', perViewer: 1 });
  const vq = Core.sanitizeQueue(null);
  variants.forEach((u, i) => Core.addEntry(vq, vl, { user: u, text: String(i % 10).repeat(11) }, 1000 + i));
  assert.equal(vq.entries.length, 1, 'youtube lane: replaced in place, never a second entry');
  const tl = Core.sanitizeLane({ id: 't', name: 't', command: '!q', type: 'text' });
  const tq = Core.sanitizeQueue(null);
  variants.forEach((u) => Core.addEntry(tq, tl, { user: u, text: 'hi' }, 1));
  assert.equal(tq.entries.length, 1, 'text lane: one place per person');
  assert.notEqual(Core.nameKey('Sam'), Core.nameKey('Samuel'));
  assert.notEqual(Core.nameKey('Bob'), Core.nameKey('Rob'));
  assert.equal(Core.nameKey('Sam'), Core.nameKey('Sam‍'));
});

test('provider lanes: chat tracks are unapproved, hand-added ones approved, name variants share one cap, overlay hides them', () => {
  for (const [type, cmd, text] of [['spotify', '!spotify', '4uLU6hMCjMI75M1A2tKUQC'], ['soundcloud', '!sc', 'artist/track']]) {
    const lane = Core.sanitizeLane({ id: 'm', name: 'm', command: cmd, type, hold: false, cooldownSecs: 0 });
    assert.equal(lane.hold, true);
    const q = Core.sanitizeQueue(null);
    const a = Core.addEntry(q, lane, { user: 'Sam', text }, 1).entry;
    assert.deepEqual([a.held, Core.isApproved(a), Core.isPublic(a, type)], [true, false, false]);
    assert.equal(Core.addEntry(q, lane, { user: 'Sam‍', text }, 2).reason, 'viewer_cap');
    assert.equal(Core.addEntry(q, lane, { user: 'Ｓаm', text }, 3).reason, 'viewer_cap');
    Core.setHeld(q, a.id, false);
    assert.equal(Core.isPublic(a, type), true);
    assert.equal(Core.isApproved(Core.addEntry(q, lane, { user: 'me', text, manual: true }, 4).entry), true);
  }
});

test('prepublish: ?keyUrl= on the admin page is NOT applied silently; Accept applies it; http is refused', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await chrome.newPage({ isolated: true });
  await page.goto(`${web.url}/index.html?test=1&admin=true&channel=x&keyUrl=${encodeURIComponent('https://keys.example.net/k')}`);
  await page.waitFor("!!window.__chatqTest");
  await page.waitFor("!document.getElementById('keyUrlConfirm').hidden");
  assert.equal(await page.eval("document.getElementById('keyUrlConfirmHost').textContent"), 'keys.example.net');
  assert.equal(await page.eval("JSON.parse(localStorage.getItem('chatqueue_settings') || '{}').keyUrl || ''"), '', 'nothing stored before Accept');
  await page.eval("document.getElementById('keyUrlRejectBtn').click(), true");
  assert.equal(await page.eval("JSON.parse(localStorage.getItem('chatqueue_settings') || '{}').keyUrl || ''"), '');
  await page.goto(`${web.url}/index.html?test=1&admin=true&channel=x&keyUrl=${encodeURIComponent('https://keys.example.net/k')}`);
  await page.waitFor("!document.getElementById('keyUrlConfirm').hidden");
  await page.eval("document.getElementById('keyUrlAcceptBtn').click(), true");
  await page.waitFor("(JSON.parse(localStorage.getItem('chatqueue_settings') || '{}').keyUrl || '').startsWith('https://keys.example.net')");
  await page.goto(`${web.url}/index.html?test=1&admin=true&channel=x&keyUrl=${encodeURIComponent('http://evil.example/k')}`);
  await page.waitFor("!!window.__chatqTest");
  assert.equal(await page.eval("document.getElementById('keyUrlConfirm').hidden"), true, 'http is not even offered');
  await page.close();
});

test('prepublish: no Kick chat key configured shows a one-line setup hint with a README link', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await chrome.newPage({ isolated: true });
  await page.goto(`${web.url}/index.html?test=1&admin=true&channel=somechannel`);
  await page.waitFor("!!window.__chatqTest");
  await page.waitFor("/Setup needed.*chat key/.test(document.getElementById('notice').textContent)");
  assert.equal(await page.eval("document.querySelectorAll('#notice a[href*=\"github.com/CrandellWS/chatq#kick-chat-key\"]').length > 0"), true);
  await page.close();
});

test('prepublish: song-lane requests never draw a viewer-chosen YouTube thumbnail on stream (text only)', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const lane = { id: 'songs', name: 'Songs', command: '!sr', type: 'songs', open: true, cooldownSecs: 0 };
  const ov = await overlayPage([lane], '?test=1&admin=false&lane=songs&channel=x&bg=transparent');
  await feed(ov, 'rando', '!sr ' + ID);
  await ov.waitFor("document.querySelectorAll('.ov-row').length === 1");
  assert.equal(await ov.eval("document.querySelectorAll('.ov-row img, img').length"), 0);
  await ov.close();
  const np = await overlayPage([lane], '?test=1&view=nowplaying&lane=songs');
  await feed(np, 'rando', '!sr ' + ID);
  await np.waitFor("document.getElementById('npTitle').textContent !== 'Nothing queued yet'");
  assert.equal(await np.eval("document.querySelectorAll('img').length"), 0);
  await np.close();
});
