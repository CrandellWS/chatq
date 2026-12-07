// Song requests end to end: mock Kick sends SIGNED chat webhooks -> the real Worker + Hub -> the real ChatQ page in headless Chrome.
// Covers !sr (limits, cooldown, XSS payload), the Now Playing overlay following the queue, and the display-only !song command
// (nothing is ever POSTed to Kick: Reply in chat stays off, so the mock must record zero sends).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, sleep } from '../helpers/stack.mjs';
import { launchChrome } from '../../../app/test/helpers/chrome.mjs';
import { startStatic } from '../../../app/test/helpers/static-server.mjs';

let st, web, chrome, admin, np;
before(async () => {
  web = await startStatic();
  st = await startStack({ origin: web.url, redirectUri: `${web.url}/index.html`, vars: { SEND_ENABLED: '1' } });
  chrome = await launchChrome();
});
after(async () => {
  if (chrome) await chrome.close();
  if (st) await st.stop();
  if (web) await web.stop();
});
const hook = (sender, content) => st.hook({ broadcaster: 'A', sender, content });
const open = () => admin.eval("JSON.stringify(__q().map(e => e.user + ':' + e.text))").then(JSON.parse);

test('!sr through signed webhooks: limit, cooldown, hostile text; Now Playing follows; !song pops the card; nothing is posted', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome/Chromium found');
  admin = await chrome.newPage({ isolated: false });
  await admin.goto(`${web.url}/index.html?test=1&relay=${encodeURIComponent(st.url)}`);
  await admin.waitFor("!document.getElementById('relayConfirm').hidden");
  await admin.eval("document.getElementById('relayAcceptBtn').click(), true");
  await admin.waitFor("!document.getElementById('signInBtn').disabled");
  await admin.eval("document.getElementById('signInBtn').click(), true");
  await admin.waitFor("document.getElementById('relayWho').textContent.includes('streamer_a')", 15000);
  await admin.waitFor("document.getElementById('stSub').dataset.state === 'ok'", 15000);
  // the sign-in redirect dropped ?test=1 (test hooks): reload with it; the session is kept in this profile's storage
  await admin.goto(`${web.url}/index.html?test=1`);
  await admin.waitFor("!!window.__chatqTest && document.getElementById('stSub').dataset.state === 'ok'", 15000);
  // add the song lane through the real form, with a 3 second cooldown
  await admin.eval("(() => { document.getElementById('laneAddType').value = 'songs'; document.getElementById('laneAddForm').requestSubmit(); return true; })()");
  await admin.waitFor("__chatqTest.lanes().some(l => l.type === 'songs')");
  const lane = await admin.eval("JSON.stringify(__chatqTest.lanes().find(l => l.type === 'songs'))").then(JSON.parse);
  assert.deepEqual([lane.command, lane.perViewer, lane.cooldownSecs], ['!sr', 1, 30]);
  await admin.eval(`(() => { const i = document.querySelector('#lane_${lane.id}_cooldownSecs'); i.value = '3'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await admin.eval(`(() => { const i = document.getElementById('setNowCmd'); i.value = '!song'; i.dispatchEvent(new Event('change', { bubbles: true })); const s = document.getElementById('setNowSecs'); s.value = '2'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await admin.eval(`window.__q = () => __chatqTest.queue(${JSON.stringify(lane.id)}).entries.filter(e => e.status === 'open')`);

  // the Now Playing overlay, same browser profile (like an OBS source next to its dock); it listens to chat too (for !song)
  np = await chrome.newPage({ isolated: false });
  await np.goto(`${web.url}/index.html?test=1&view=nowplaying&lane=${lane.id}&pop=1&src=relay&relay=${encodeURIComponent(st.url)}&channel=streamer_a&sr=!sr&song=!song&songsecs=2&bg=transparent`);
  await np.waitFor("!!window.__chatqTest");
  await np.waitFor("window.__chatqState().target === true", 15000);

  assert.equal((await hook('C', '!sr Queen - Bohemian Rhapsody')).status, 200);
  await admin.waitFor("window.__q().length === 1", 10000);
  await hook('C', '!sr Second Request');              // over the per-viewer limit
  await hook('B', '!sr <img src=x onerror=window.__pwn=1> - <script>window.__pwn=2</script>');
  await hook('B', '!sr Again');                       // B: limit again
  await hook('B', '!q not a song');                   // wrong lane command for this lane: goes to the !q lane
  await admin.waitFor("window.__q().length === 2", 10000);
  await sleep(1500);
  assert.deepEqual((await open()).length, 2);
  assert.equal((await open())[0], 'chatter_c:Queen - Bohemian Rhapsody');
  assert.equal((await open())[1].split(':')[0], 'streamer_b');
  // Now Playing shows the first request and the next one, as text
  await np.waitFor("document.getElementById('npTitle').textContent === 'Bohemian Rhapsody'", 10000);
  assert.equal(await np.eval("document.getElementById('npArtist').textContent"), 'Queen');
  await np.waitFor("document.querySelectorAll('#npNext .np-row').length === 1");
  assert.match(await np.eval("document.querySelector('#npNext .np-rtitle').textContent"), /<img src=x onerror=window.__pwn=1> - <script>/);
  for (const p of [admin, np]) {
    assert.equal(await p.eval('window.__pwn'), undefined);
    assert.equal(await p.eval("document.querySelectorAll('#npCard img[src=x], #list img').length"), 0);
  }
  // the streamer presses Done: the card moves on
  await admin.eval("document.querySelector('#laneTabs button[data-lane=" + lane.id + "]') && document.querySelector('#laneTabs button[data-lane=" + lane.id + "]').click(), true");
  await admin.waitFor("document.querySelectorAll('#list .row').length === 2");
  await admin.eval("document.querySelector('#list .row [data-act=done]').click(), true");
  await np.waitFor("document.getElementById('npTitle').textContent.startsWith('<script>')", 10000);
  // cooldown: C asks again right after finishing: still inside 3 s? wait it out, then it is accepted
  await sleep(3200);
  await hook('C', '!sr Daft Punk - One More Time');
  await admin.waitFor("window.__q().some(e => e.text === 'Daft Punk - One More Time')", 10000);
  // !song: hidden card (pop=1) pops for 2 seconds
  assert.equal(await np.eval("document.getElementById('npCard').classList.contains('shown')"), false);
  await hook('C', '!song');
  await np.waitFor("document.getElementById('npCard').classList.contains('shown')", 5000);
  await np.waitFor("!document.getElementById('npCard').classList.contains('shown')", 6000);
  assert.equal((await open()).length, 2, '!song added nothing');
  // display only: ChatQ posted nothing to Kick
  assert.equal(st.mock.state.sent.length, 0);
  assert.deepEqual([admin.exceptions, np.exceptions], [[], []]);
  const bad = (p) => p.logErrors.filter((e) => !/ytimg|ERR_NAME_NOT_RESOLVED/i.test(e));
  assert.deepEqual([bad(admin), bad(np)], [[], []]);
});
