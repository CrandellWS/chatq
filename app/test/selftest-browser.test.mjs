// The in-page self-test (?selftest=1), run in headless Chrome. Also checks the
// page boots with no uncaught exceptions in the admin and overlay views.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChrome } from './helpers/chrome.mjs';
import { startStatic } from './helpers/static-server.mjs';

let chrome;
let web;
before(async () => {
  chrome = await launchChrome();
  web = await startStatic();
});
after(async () => {
  if (chrome) await chrome.close();
  if (web) await web.stop();
});

test('in-page self-test passes in headless Chrome', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome/Chromium found');
  const page = await chrome.newPage();
  await page.goto(`${web.url}/index.html?selftest=1`);
  const r = await page.waitFor('window.__selftest && JSON.stringify(window.__selftest)', 30000);
  const st = JSON.parse(r);
  const failed = st.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.info}`);
  t.diagnostic(`self-test ${st.pass}/${st.pass + st.fail}`);
  assert.deepEqual(failed, []);
  assert.ok(st.pass > 100);
  await page.close();
});

test('admin and overlay views boot without uncaught errors', async (t) => {
  if (!chrome) return t.skip('NOT RUN: no Chrome/Chromium found');
  for (const q of ['', '?admin=false&channel=examplechannel&bg=transparent']) {
    const page = await chrome.newPage();
    await page.goto(`${web.url}/index.html${q}`);
    await page.waitFor("document.readyState === 'complete'");
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(page.exceptions, [], `uncaught errors for ${q || 'admin'}`);
    await page.close();
  }
});
