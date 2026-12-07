// Headless Chrome: the page with zero, one and three lanes; the YouTube lane (markup only, the network is blocked so YouTube is
// never contacted); the player frame stays the same node through re-renders; reload resume; remote protocol and the one-player rule.
// Real YouTube playback is NOT tested here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChrome } from './helpers/chrome.mjs';
import { startStatic } from './helpers/static-server.mjs';

let chrome, web;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => { chrome = await launchChrome(); web = await startStatic(); });
after(async () => { if (chrome) await chrome.close(); if (web) await web.stop(); });

const ID = 'dQw4w9WgXcQ';
const T = (id, command, o = {}) => ({ id, name: id, command, type: 'text', open: true, ...o });
const Y = (id, command, o = {}) => ({ id, name: id, command, type: 'youtube', open: true, ...o });
const j = (x) => JSON.parse(JSON.stringify(x));
// Seed storage, then load the page again so the page's bootstrap (CSP) sees it.
async function seededPage(opts, lanes, { queues, playstate, ytlocal } = {}, query = '?test=1') {
  const page = await chrome.newPage(opts);
  await page.goto(`${web.url}/index.html?test=1`);
  await page.eval('localStorage.clear(), true');
  const set = { chatqueue_settings: lanes ? { v: 3, lanes } : undefined, chatqueue_queues: queues, chatqueue_playstate: playstate, chatqueue_ytlocal: ytlocal };
  await page.eval(`(() => { const s = ${JSON.stringify(set)}; for (const k of Object.keys(s)) if (s[k] !== undefined) localStorage.setItem(k, JSON.stringify(s[k])); return true; })()`);
  page.exceptions.length = 0; page.logErrors.length = 0;
  await page.goto(`${web.url}/index.html${query}`);
  await page.waitFor("document.readyState === 'complete' && !!window.__chatqTest");
  return page;
}
const ytOnly = (errs) => errs.filter((e) => !/youtube|ytimg|ERR_NAME_NOT_RESOLVED/i.test(e));

for (const [label, lanes, n] of [['zero lanes (fresh install)', null, 1], ['one lane', [T('main', '!q')], 1], ['three lanes', [T('main', '!q'), T('songs', '!sr'), T('games', '!g', { maxEntries: 2 })], 3]]) {
  test(`page loads with no console errors: ${label}`, async (t) => {
    if (!chrome) return t.skip('NOT RUN: no Chrome');
    const page = await seededPage({ isolated: n !== 3 }, lanes);
    await sleep(300);
    assert.deepEqual(page.exceptions, []); assert.deepEqual(page.logErrors, []);
    assert.deepEqual(page.console.filter((c) => /error|warn/i.test(c)), []);
    assert.equal(await page.eval("document.querySelectorAll('#laneEditors .laneed').length"), n);
    assert.equal(await page.eval("document.getElementById('laneTabs').hidden"), n === 1, 'tabs only with more than one lane');
    assert.equal(await page.eval("document.getElementById('ytPlayers').children.length"), 0);
    assert.equal(await page.eval("document.querySelector('meta[http-equiv=Content-Security-Policy]').content.includes('youtube')"), false, 'CSP unchanged without a YouTube lane');
    if (n === 3) {
      // routing and per-lane state through the real page
      await page.eval("__chatqTest.feed('ann', '!sr my song'), __chatqTest.feed('ann', '!g halo'), __chatqTest.feed('bo', '!g doom'), __chatqTest.feed('cy', '!g late'), __chatqTest.feed('di', '!q hi'), true");
      const q = (id) => page.eval(`JSON.stringify(__chatqTest.queue('${id}').entries.map(e => e.user + ':' + e.text))`).then(JSON.parse);
      assert.deepEqual(await q('songs'), ['ann:my song']); assert.deepEqual(await q('games'), ['ann:halo', 'bo:doom']); assert.deepEqual(await q('main'), ['di:hi']);
      await page.eval("document.querySelector('#laneTabs button[data-lane=songs]').click(), true");
      await page.waitFor("[...document.querySelectorAll('#list .name')].map(n => n.textContent).join() === 'ann'");
      // the overlay: all lanes, then one lane
      const ov = await chrome.newPage({ isolated: false });
      await ov.goto(`${web.url}/index.html?admin=false&bg=transparent&channel=x`); await sleep(300);
      assert.equal(await ov.eval("document.querySelectorAll('.ov-lane').length"), 3);
      const ov1 = await chrome.newPage({ isolated: false });
      await ov1.goto(`${web.url}/index.html?admin=false&lane=games&channel=x`); await sleep(300);
      assert.equal(await ov1.eval("document.querySelectorAll('.ov-lane').length"), 1);
      assert.equal(await ov1.eval("document.querySelector('.ov-title').textContent"), 'games');
      assert.deepEqual([...ov.exceptions, ...ov1.exceptions], []);
      await ov.close(); await ov1.close();
    }
    assert.deepEqual(page.exceptions, []);
    await page.close();
  });
}

const seedQ = (...ids) => ({ v: 3, lanes: { vid: { entries: ids.map((id, i) => ({ id, user: 'u' + i, text: String(i).repeat(11), vid: String(i).repeat(11), status: 'open', joinedAt: i + 1, started: false, approved: true })) } } });

test('YouTube lane renders thumbnail markup and a player container; CSP gets exactly the YouTube additions; YouTube is not contacted', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await seededPage({}, [T('main', '!q'), Y('vid', '!yt')], { ytlocal: { vid: true } });
  assert.equal(await page.eval('window.__chatqYt'), true);
  const csp = await page.eval("document.querySelector('meta[http-equiv=Content-Security-Policy]').content");
  assert.equal(csp, "default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com; style-src 'unsafe-inline'; connect-src https://kick.com wss://ws-us2.pusher.com; frame-src https://www.youtube-nocookie.com https://www.youtube.com; img-src data: https://i.ytimg.com; base-uri 'none'; form-action 'none'");
  await page.eval("__chatqTest.feed('ann', '!yt https://youtu.be/dQw4w9WgXcQ?t=5'), __chatqTest.feed('bo', '!yt hello'), __chatqTest.feed('cy', '!yt aaaaaaaaaaa'), __chatqTest.feed('di', '!yt dQw4w9WgXcQ.'), true");
  const ents = await page.eval("JSON.stringify(__chatqTest.queue('vid').entries.map(e => e.user + ':' + e.vid))").then(JSON.parse);
  assert.deepEqual(ents, ['ann:' + ID, 'cy:aaaaaaaaaaa'], 'junk and look-alikes ignored silently');
  await page.eval("document.querySelector('#laneTabs button[data-lane=vid]').click(), true");
  await page.waitFor("document.querySelectorAll('#list img.thumb').length === 2");
  assert.deepEqual(await page.eval("JSON.stringify([...document.querySelectorAll('#list img.thumb')].map(i => i.src))").then(JSON.parse),
    [`https://i.ytimg.com/vi/${ID}/hqdefault.jpg`, 'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg']);
  // the player container: one panel, a stage, and (after the settle time) the frame on the nocookie host
  assert.equal(await page.eval("document.querySelectorAll('#ytPlayers .ytbox .ytstage').length"), 1);
  await sleep(1500);
  assert.equal(await page.eval('__chatqTest.frames().filter(Boolean).length'), 0, 'nothing plays until the streamer approves');
  await page.eval("document.querySelector('#list [data-act=approve]').click(), true");
  await page.waitFor("__chatqTest.frames().length === 1 && !!__chatqTest.frames()[0]", 12000);
  assert.match(await page.eval('__chatqTest.frames()[0].src'), new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${ID}\\?`));
  assert.equal(await page.eval('__chatqTest.frames()[0].getAttribute("referrerpolicy")'), 'strict-origin-when-cross-origin');
  assert.deepEqual(page.exceptions, []);
  assert.deepEqual(ytOnly(page.logErrors), [], 'only the (blocked) YouTube requests failed');
  await page.close();
});

test('QUIET PLAYER in the page: the frame node stays the same, with zero extra loads, through list re-renders, chat, a chat reconnect and settings saves', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const page = await seededPage({}, [T('main', '!q'), Y('vid', '!yt')], { ytlocal: { vid: true }, queues: seedQ('e0', 'e1', 'e2') });
  await page.waitFor("__chatqTest.frames().length === 1 && !!__chatqTest.frames()[0]", 12000);
  await page.eval("window.__f = __chatqTest.frames()[0]; window.__loads = __chatqTest.ctl('vid').state.loads; window.__id = __chatqTest.ctl('vid').state.id; true");
  assert.equal(await page.eval('window.__loads'), 1);
  for (let i = 0; i < 25; i++) {
    await page.eval(`__chatqTest.feed('v${i}', '!yt ${String(i % 10).repeat(11)}'), __chatqTest.feed('t${i}', '!q hi'), true`);
    if (i % 4 === 0) await page.eval("__chatqTest.reconnect(), true");
    if (i % 5 === 0) await page.eval("(() => { const el = document.getElementById('lane_vid_maxEntries'); el.value = String(40 + " + i + "); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
    if (i % 6 === 0) await page.eval("document.querySelector('#laneTabs button[data-lane=" + (i % 12 === 0 ? 'main' : 'vid') + "]').click(), true");
    if (i % 7 === 0) await page.eval("(() => { const b = document.querySelector('#list li:last-child [data-act=remove]'); if (b) b.click(); return true; })()");
    if (i % 9 === 0) await page.eval("(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'chatqueue_queues' })); return true; })()");
  }
  await sleep(1500); // let the 1 s timers and renders run
  assert.equal(await page.eval('__chatqTest.frames()[0] === window.__f'), true, 'same iframe node');
  assert.equal(await page.eval("document.contains(window.__f) && document.querySelectorAll('iframe').length"), 1);
  assert.equal(await page.eval("__chatqTest.ctl('vid').state.loads"), 1, 'the player was told to load exactly once');
  assert.equal(await page.eval("__chatqTest.ctl('vid').state.id === window.__id"), true, 'still the same now-playing entry');
  assert.deepEqual(page.exceptions, []);
  await page.close();
});

test('reload resume: the now-playing entry and position come back; a removed entry does not; empty queue is fine', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const lanes = [T('main', '!q'), Y('vid', '!yt')];
  const a = await seededPage({}, lanes, { ytlocal: { vid: true }, queues: seedQ('e0', 'e1', 'e2'), playstate: { v: 3, lanes: { vid: { id: 'e1', t: 73.4, paused: false, at: 1 } } } });
  await a.waitFor("!!__chatqTest.ctl('vid')", 12000);
  assert.deepEqual(await a.eval("JSON.stringify([__chatqTest.ctl('vid').state.id, Math.floor(__chatqTest.ctl('vid').state.pos)])").then(JSON.parse), ['e1', 73]);
  await a.close();
  const b = await seededPage({}, lanes, { ytlocal: { vid: true }, queues: seedQ('e0', 'e2'), playstate: { v: 3, lanes: { vid: { id: 'e1', t: 50, paused: false, at: 1 } } } });
  await b.waitFor("!!__chatqTest.ctl('vid')", 12000);
  assert.equal(await b.eval("__chatqTest.ctl('vid').state.id"), 'e0', 'the removed entry is not resurrected: the first open entry plays from 0');
  await b.close();
  const c = await seededPage({}, lanes, { ytlocal: { vid: true }, queues: seedQ(), playstate: { v: 3, lanes: { vid: { id: 'e1', t: 50, paused: false, at: 1 } } } });
  await c.waitFor("!!__chatqTest.ctl('vid')", 12000);
  assert.deepEqual(await c.eval("JSON.stringify([__chatqTest.ctl('vid').state.id, __chatqTest.ctl('vid').state.phase])").then(JSON.parse), [null, 'idle']);
  assert.deepEqual([...a.exceptions, ...b.exceptions, ...c.exceptions], []);
  await c.close();
});

test('remote protocol and one player per browser: the OBS overlay hosts the player, the dock controls it, an admin page yields', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome');
  const lanes = [T('main', '!q'), Y('vid', '!yt')];
  // overlay (OBS browser source) and dock (?view=remote) share one browser context, like OBS
  const ov = await seededPage({ isolated: false }, lanes, { queues: seedQ('e0', 'e1', 'e2') }, '?test=1&admin=false&lane=vid&player=1&yt=1&channel=x&bg=transparent');
  await ov.waitFor("!!__chatqTest.ctl('vid') && __chatqTest.ctl('vid').state.id === 'e0'", 12000);
  assert.equal(await ov.eval("document.querySelectorAll('.ov-stage iframe').length"), 1, 'the overlay holds the player');
  const dock = await chrome.newPage({ isolated: false });
  await dock.goto(`${web.url}/index.html?view=remote&yt=1&test=1`);
  await dock.waitFor("document.querySelector('.ytbox .hint') && /OBS overlay/.test(document.querySelector('.ytbox .hint').textContent)", 10000);
  assert.equal(await dock.eval("document.querySelectorAll('iframe').length"), 0, 'the dock never hosts a player');
  assert.equal(await dock.eval("!!__chatqTest.ctl('vid')"), false);
  // Skip from the dock -> overlay marks e0 done and moves to e1; the dock sees it
  await dock.eval("document.querySelector('.ytbox [data-yt=skip]').click(), true");
  await ov.waitFor("__chatqTest.ctl('vid').state.id === 'e1'", 8000);
  assert.equal(await ov.eval("JSON.stringify(__chatqTest.queue('vid').entries.map(e => e.id + ':' + e.status))"), '["e0:done","e1:open","e2:open"]');
  await dock.waitFor("/u1/.test(document.querySelector('.ytbox .who').textContent)", 8000);
  // Volume and Remove from the dock
  await dock.eval("(() => { const v = document.querySelector('.ytbox input[type=range]'); v.value = '35'; v.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  await ov.waitFor("__chatqTest.ctl('vid').state.vol === 35", 5000);
  await dock.eval("document.querySelector('.ytbox [data-yt=remove]').click(), true");
  await ov.waitFor("__chatqTest.ctl('vid').state.id === 'e2'", 8000);
  assert.equal(await ov.eval("__chatqTest.queue('vid').entries.some(e => e.id === 'e1')"), false);
  // an admin page in the same browser that asks to play locally must not start a second player
  await dock.eval("localStorage.setItem('chatqueue_ytlocal', JSON.stringify({ vid: true })), true");
  const adm = await chrome.newPage({ isolated: false });
  await adm.goto(`${web.url}/index.html?test=1`);
  await adm.waitFor("document.readyState === 'complete' && !!window.__chatqTest");
  await sleep(4500); // longer than the settle time
  assert.equal(await adm.eval("!!__chatqTest.ctl('vid')"), false, 'admin acts as a remote');
  assert.equal(await adm.eval("document.querySelectorAll('iframe').length"), 0);
  assert.match(await adm.eval("document.querySelector('.ytbox .hint').textContent"), /OBS overlay/);
  assert.equal(await ov.eval("document.querySelectorAll('iframe').length"), 1);
  assert.deepEqual([...ov.exceptions, ...dock.exceptions, ...adm.exceptions], []);
  await adm.close(); await dock.close(); await ov.close();
});
