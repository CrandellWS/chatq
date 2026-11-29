// Mock Kick + the real Worker and Hub Durable Object under Miniflare (workerd), all on 127.0.0.1.
import crypto from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockKick } from '../../../mock-kick/mock-kick.js';
import { startWorker } from '../../tools/miniflare-runner.mjs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startStack(o = {}) {
  const clientId = `test-client-${crypto.randomBytes(4).toString('hex')}`;
  const clientSecret = `test-secret-${crypto.randomBytes(16).toString('hex')}`;
  const origin = o.origin || 'http://127.0.0.1:1';
  const redirectUri = o.redirectUri || `${origin}/index.html`;
  const mock = await startMockKick({ clients: { [clientId]: { secret: clientSecret, redirectUris: [redirectUri] } }, ...(o.mock || {}) });
  const persistDir = mkdtempSync(join(tmpdir(), 'chatq-relay-persist-'));
  const logs = [];
  const worker = await startWorker({
    persistDir, logs,
    bindings: {
      KICK_CLIENT_ID: clientId, KICK_CLIENT_SECRET: clientSecret, REDIRECT_URI: redirectUri, ALLOWED_ORIGINS: origin,
      KICK_ID_BASE: mock.url, KICK_API_BASE: mock.url, KICK_TEST_HOSTS: '1', ...(o.vars || {}),
    },
  });
  return {
    clientId, clientSecret, origin, redirectUri, mock, worker, url: worker.url, logs, persistDir,
    hook: (opts) => mock.sendWebhook(`${worker.url}/webhook`, opts),
    async stop() { await worker.stop().catch(() => {}); await mock.stop().catch(() => {}); },
  };
}

export function openSocket(stack, bid, { origin = stack.origin, ip } = {}) {
  const headers = { origin };
  if (ip) headers['cf-connecting-ip'] = ip;
  const ws = new WebSocket(`${stack.url.replace('http', 'ws')}/ws?bid=${bid}`, { headers });
  const msgs = [];
  const s = {
    ws, msgs,
    chats: () => msgs.filter((m) => m.t === 'chat'),
    errs: () => msgs.filter((m) => m.t === 'err'),
    opened: new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', () => reject(new Error('socket error')), { once: true }); }),
    closed: new Promise((resolve) => ws.addEventListener('close', (e) => resolve({ code: e.code, reason: e.reason }), { once: true })),
    send: (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o)),
    async waitFor(pred, ms = 4000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { const hit = msgs.find(pred); if (hit) return hit; await sleep(20); }
      throw new Error('timeout waiting for socket message');
    },
  };
  ws.addEventListener('message', (e) => { try { msgs.push(JSON.parse(e.data)); } catch { msgs.push({ raw: String(e.data) }); } });
  s.opened.catch(() => {});
  return s;
}

export async function boundSocket(stack, userKey, token, opts) {
  const s = openSocket(stack, stack.mock.state.users[userKey].user_id, opts);
  await s.opened;
  s.send({ type: 'auth', token });
  await s.waitFor((m) => m.t === 'hello');
  return s;
}

export function readAllFiles(dir) {
  const out = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else out.push({ path: p, buf: readFileSync(p) }); } };
  walk(dir);
  return out;
}

/** Every token-shaped value the mock issued or saw, plus the client secret. */
export function tokenMaterial(stack) {
  const vals = new Set([stack.clientSecret]);
  for (const r of stack.mock.requests) {
    const a = /^Bearer (.+)$/.exec(r.headers.authorization || '');
    if (a) vals.add(a[1]);
    if ((r.headers['content-type'] || '').includes('x-www-form-urlencoded')) {
      const f = new URLSearchParams(r.body);
      for (const k of ['code', 'code_verifier', 'refresh_token', 'token', 'client_secret']) if (f.get(k)) vals.add(f.get(k));
    }
  }
  for (const k of stack.mock.state.access.keys()) vals.add(k);
  for (const k of stack.mock.state.refresh.keys()) vals.add(k);
  return [...vals].filter((v) => v && v.length >= 8);
}
