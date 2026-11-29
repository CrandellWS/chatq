// app/test/helpers/chrome.mjs
// Minimal headless Chrome driver over the DevTools protocol, no dependencies
// (uses Node's built-in WebSocket). Headless only: no window ever opens.
// All non-loopback hostnames are blocked with --host-resolver-rules, so a test
// page can never reach the internet. Returns null if no Chrome is installed.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function chromePath() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  return CANDIDATES.find((p) => existsSync(p)) || null;
}

export async function launchChrome() {
  const exe = chromePath();
  if (!exe) return null;
  const dir = mkdtempSync(join(tmpdir(), 'chatq-chrome-'));
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--mute-audio', '--no-proxy-server', '--password-store=basic', '--use-mock-keychain',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank',
  ];
  const proc = spawn('nice', ['-n', '15', exe, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('chrome did not start')), 20000);
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error(`chrome exited ${c}`)); });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('cdp connect failed')); });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message}`)); else resolve(m.result);
    } else if (m.method) {
      for (const fn of listeners) fn(m);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });

  async function newPage({ isolated = true } = {}) {
    let browserContextId;
    if (isolated) browserContextId = (await send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const console = [];
    const exceptions = [];
    const logErrors = []; // browser-side errors (blocked requests, CSP violations, failed loads) as "text url"
    const onEvent = (m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') logErrors.push(`${m.params.entry.text} ${m.params.entry.url || ''}`.trim());
      if (m.method === 'Runtime.consoleAPICalled') console.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    };
    listeners.add(onEvent);
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Log.enable', {}, sessionId);
    const page = {
      targetId, sessionId, console, exceptions, logErrors,
      async goto(url) {
        const loaded = new Promise((resolve) => {
          const fn = (m) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') { listeners.delete(fn); resolve(); } };
          listeners.add(fn);
        });
        await send('Page.navigate', { url }, sessionId);
        await Promise.race([loaded, sleep(15000)]);
      },
      async eval(expression) {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(`page eval failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        return r.result.value;
      },
      async waitFor(expression, ms = 10000, step = 50) {
        const end = Date.now() + ms;
        let last;
        while (Date.now() < end) {
          try { last = await page.eval(expression); } catch { last = undefined; }
          if (last) return last;
          await sleep(step);
        }
        throw new Error(`timeout waiting for: ${expression}`);
      },
      async close() {
        listeners.delete(onEvent);
        await send('Target.closeTarget', { targetId }).catch(() => {});
        if (browserContextId) await send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      },
    };
    return page;
  }

  return {
    newPage,
    async close() {
      try { await send('Browser.close'); } catch { /* ignore */ }
      try { ws.close(); } catch { /* ignore */ }
      await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(5000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}
