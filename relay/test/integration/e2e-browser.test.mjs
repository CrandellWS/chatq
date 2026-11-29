// End to end in headless Chrome: the real ChatQ page, the real Worker + Hub under Miniflare, the mock Kick.
// Sign in, allow replies, subscribe; the mock sends a SIGNED `!q song`; the page shows the entry; exactly
// one reply with the right text is POSTed to the mock; Kick's echo of that reply is ignored; a second
// broadcaster (separate browser profile) never sees the first one's chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, sleep } from '../helpers/stack.mjs';
import { launchChrome } from '../../../app/test/helpers/chrome.mjs';
import { startStatic } from '../../../app/test/helpers/static-server.mjs';

const MARKER = '⁠';
let st, web, chrome, pageA, pageB;
const names = (page) => page.eval("JSON.stringify([...document.querySelectorAll('#list .name')].map(n => n.textContent))").then(JSON.parse);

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

async function signIn(page, who) {
  await page.goto(`${web.url}/index.html?relay=${encodeURIComponent(st.url)}`);
  await page.waitFor("!document.getElementById('relayConfirm').hidden");
  await page.eval("document.getElementById('relayAcceptBtn').click(), true");
  await page.waitFor("!document.getElementById('signInBtn').disabled");
  await page.eval("document.getElementById('signInBtn').click(), true");
  await page.waitFor(`document.getElementById('relayWho').textContent.includes('${who}')`, 15000);
  await page.waitFor("document.getElementById('stSub').dataset.state === 'ok'", 15000);
}

test('sign in, allow replies, !q song -> entry shown and exactly one reply POSTed', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome/Chromium found');
  pageA = await chrome.newPage();
  await signIn(pageA, 'streamer_a');
  assert.equal(st.mock.state.subs.size, 1, 'one chat subscription at Kick');
  // replies need a new consent with chat:write
  assert.equal(await pageA.eval("document.getElementById('setReplies').disabled"), true, 'switch unavailable before chat:write');
  await pageA.eval("document.getElementById('allowRepliesBtn').click(), true");
  await pageA.waitFor("!document.getElementById('setReplies').disabled && window.__chatqState().relay.connected", 15000);
  const authz = st.mock.requests.filter((r) => r.path === '/oauth/authorize');
  assert.equal(authz.at(-1).query.scope, 'user:read channel:read events:subscribe chat:write');
  assert.equal(await pageA.eval("document.getElementById('replyBanner').hidden"), true, 'no banner while replies are off');
  await pageA.eval("document.getElementById('setReplies').click(), true");
  try {
    await pageA.waitFor("document.getElementById('replyBannerLabel').textContent === 'REPLIES ON' && !document.getElementById('replyBanner').hidden", 10000);
  } catch (e) {
    t.diagnostic(await pageA.eval("JSON.stringify({ label: document.getElementById('replyBannerLabel').textContent, text: document.getElementById('replyBannerText').textContent, why: document.getElementById('replyWhy').textContent, chips: [...document.querySelectorAll('.chip')].map(c => c.dataset.state + ':' + c.textContent), notices: document.getElementById('notice').textContent, state: window.__chatqState() })"));
    throw e;
  }
  await pageA.waitFor("document.getElementById('stSub').dataset.state === 'ok'", 15000);

  const r = await st.hook({ broadcaster: 'A', sender: 'C', content: '!q song' });
  assert.equal(r.status, 200);
  await pageA.waitFor("[...document.querySelectorAll('#list .name')].some(n => n.textContent === 'chatter_c')", 10000);
  const text = await pageA.eval("document.querySelector('#list .text').textContent");
  assert.equal(text, 'song');
  const end = Date.now() + 8000;
  while (Date.now() < end && st.mock.state.sent.length < 1) await sleep(50);
  assert.equal(st.mock.state.sent.length, 1);
  const sent = st.mock.state.sent[0];
  assert.equal(sent.content, `@chatter_c you're #1 in the queue${MARKER}`);
  assert.equal(sent.type, 'user');
  assert.equal(sent.broadcaster_user_id, 1001);
  // Kick echoes our own message back as a chat event from the broadcaster: ChatQ must ignore it.
  await st.hook({ broadcaster: 'A', sender: 'A', content: sent.content });
  await st.hook({ broadcaster: 'A', sender: 'A', content: sent.content.replace(MARKER, '') });
  await sleep(3000);
  assert.equal(st.mock.state.sent.length, 1, 'exactly one reply, no loop');
  assert.deepEqual(await names(pageA), ['chatter_c']);
  assert.equal(st.mock.state.subs.size, 1, 'still subscribed after the consent round trip (no self-unsubscribe race)');

  // !pos, Pick random and Draw each produce exactly one reply, in order.
  const waitSent = async (n) => { const e = Date.now() + 10000; while (Date.now() < e && st.mock.state.sent.length < n) await sleep(50); return st.mock.state.sent.length; };
  await st.hook({ broadcaster: 'A', sender: 'C', content: '!pos' });
  assert.equal(await waitSent(2), 2);
  assert.equal(st.mock.state.sent[1].content, `@chatter_c you're #1 of 1 in the queue${MARKER}`);
  await pageA.eval("document.getElementById('pickBtn').click(), true");
  assert.equal(await waitSent(3), 3);
  assert.equal(st.mock.state.sent[2].content, `@chatter_c you're up!${MARKER}`);
  await pageA.eval("document.getElementById('drawBtn').click(), true");
  assert.equal(await waitSent(4), 4);
  assert.equal(st.mock.state.sent[3].content, `Winner: @chatter_c${MARKER}`);
  // a viewer trying to make ChatQ type a command
  await st.hook({ broadcaster: 'A', sender: 'B', content: '!q /ban streamer_a' });
  assert.equal(await waitSent(5), 5);
  assert.equal(st.mock.state.sent[4].content, `@streamer_b you're #2 in the queue${MARKER}`);
  await sleep(2500);
  assert.equal(st.mock.state.sent.length, 5, 'no extra replies');
  for (const x of st.mock.state.sent) assert.ok(!/^[!/]/.test(x.content));
});

test('a second broadcaster never sees the first one\'s chat (and vice versa)', async (t) => {
  if (!chrome || !pageA) return t.skip('NOT RUN: needs the first test');
  st.mock.configure({ currentUser: 'B' });
  pageB = await chrome.newPage(); // separate browser context = separate storage
  await signIn(pageB, 'streamer_b');
  await st.hook({ broadcaster: 'A', sender: 'C', content: '!q onlyA' });
  await st.hook({ broadcaster: 'B', sender: 'C', content: '!q onlyB' });
  await pageB.waitFor("[...document.querySelectorAll('#list .text')].some(n => n.textContent === 'onlyB')", 10000);
  await pageA.waitFor("[...document.querySelectorAll('#list .text')].some(n => n.textContent === 'onlyA')", 10000);
  await sleep(500);
  const textsB = await pageB.eval("JSON.stringify([...document.querySelectorAll('#list .text')].map(n => n.textContent))").then(JSON.parse);
  const textsA = await pageA.eval("JSON.stringify([...document.querySelectorAll('#list .text')].map(n => n.textContent))").then(JSON.parse);
  assert.deepEqual(textsB, ['onlyB']);
  assert.ok(!textsA.includes('onlyB'));
  assert.deepEqual(pageA.exceptions, []);
  assert.deepEqual(pageB.exceptions, []);
});

test('the page never logs or exposes a token (console, DOM)', async (t) => {
  if (!chrome || !pageA) return t.skip('NOT RUN: needs the first test');
  const html = await pageA.eval('document.documentElement.outerHTML');
  const toks = [...st.mock.state.access.keys(), ...st.mock.state.refresh.keys()];
  for (const tok of toks) {
    assert.ok(!html.includes(tok), 'token in DOM');
    assert.ok(!pageA.console.some((l) => l.includes(tok)), 'token in console');
  }
});

test('L5: signing out removes that broadcaster\'s chat subscription and revokes at Kick; the other stays', async (t) => {
  if (!chrome || !pageB) return t.skip('NOT RUN: needs the earlier tests');
  const subsFor = (bid) => [...st.mock.state.subs.values()].filter((s) => s.broadcaster_user_id === bid).length;
  assert.equal(subsFor(2002), 1);
  await pageB.eval("document.getElementById('signOutBtn').click(), document.getElementById('signOutBtn').click(), true");
  const end = Date.now() + 8000;
  while (Date.now() < end && subsFor(2002) > 0) await sleep(100);
  assert.equal(subsFor(2002), 0, 'B unsubscribed');
  assert.equal(subsFor(1001), 1, 'A still subscribed');
  assert.ok(st.mock.count('/oauth/revoke') >= 1, 'revoked at Kick');
  await pageB.waitFor("document.getElementById('relayWho').textContent === 'Not signed in.'", 5000);
});
