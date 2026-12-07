// No-log rule, config agreement between the relay and the browser client, placeholder scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KICK } from '../../src/kick.js';
import { MOCK_KICK_SPEC } from '../../../mock-kick/mock-kick.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const files = (dir) => readdirSync(join(ROOT, dir)).filter((f) => /\.(js|mjs|toml|html|json)$/.test(f)).map((f) => join(dir, f)).filter((p) => statSync(join(ROOT, p)).isFile());

test('relay source contains no console.* at all (nothing can log tokens or bodies)', () => {
  for (const f of files('relay/src')) assert.ok(!/\bconsole\s*\./.test(read(f)), f);
});

test('the browser client never logs (console.*) and never puts a token in a URL', () => {
  const c = read('app/src/kick-relay-client.js');
  assert.ok(!/\bconsole\s*\./.test(c));
  assert.ok(!/[?&](token|access_token|refresh_token)=/.test(c));
});

test('browser client KICK_CONFIG agrees with relay/src/kick.js and the mock', () => {
  const ctx = { URL, URLSearchParams, TextEncoder, crypto, btoa, atob, setTimeout, clearTimeout };
  ctx.globalThis = ctx; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('app/src/kick-relay-client.js'), ctx);
  const C = JSON.parse(JSON.stringify(ctx.KickRelay.KICK_CONFIG));
  assert.equal(C.ID_BASE_DEFAULT, KICK.ID_BASE_DEFAULT);
  assert.equal(C.API_BASE_DEFAULT, KICK.API_BASE_DEFAULT);
  for (const k of Object.keys(C.PATHS)) assert.equal(C.PATHS[k], KICK.PATHS[k], k);
  for (const k of Object.keys(KICK.PATHS)) assert.equal(MOCK_KICK_SPEC.paths[k], KICK.PATHS[k], `mock ${k}`);
  assert.deepEqual(C.SCOPES_DEFAULT, [...KICK.SCOPES_DEFAULT]);
  assert.equal(C.SCOPE_SEND, KICK.SCOPE_SEND);
  assert.equal(C.SCOPE_SEPARATOR, KICK.SCOPE_SEPARATOR);
  assert.deepEqual(C.AUTHORIZE_PARAMS, { ...KICK.AUTHORIZE_PARAMS });
  assert.deepEqual(C.CHAT_EVENT, { ...KICK.CHAT_EVENT });
  assert.equal(C.CHAT_MAX_CHARS, KICK.CHAT_MAX_CHARS);
  assert.deepEqual(MOCK_KICK_SPEC.scopesAll, [...KICK.SCOPES_ALL]);
});

test('no real hostnames, ids or secrets: only Kick/Pusher hosts, the three YouTube lane hosts, loopback and placeholders', () => {
  const ALLOWED = /^([a-z]|id\.kick\.com|api\.kick\.com|kick\.com|ws-us2\.pusher\.com|(www\.|m\.|music\.)?youtube\.com|youtu\.be|www\.youtube-nocookie\.com|i\.ytimg\.com|127\.0\.0\.1|localhost|hub\.internal|mock\.local|relay\.test|[a-z0-9.-]*\.?example(\.invalid)?|[a-z0-9.-]+\.example(\.[a-z]+)?|[a-z0-9.-]*example[a-z0-9.-]*\.workers\.dev|open\.spotify\.com|w\.soundcloud\.com|(www\.)?soundcloud\.com|api\.jamendo\.com|prod-1\.storage\.jamendo\.com|licensing\.jamendo\.com|devportal\.jamendo\.com|dash\.cloudflare\.com|developers\.cloudflare\.com|docs\.kick\.com|nodejs\.org|github\.com|kick\.com\/settings)$/;
  const scan = ['relay/src', 'relay/wrangler.toml', 'app/src', 'mock-kick'];
  const list = scan.flatMap((p) => (statSync(join(ROOT, p)).isDirectory() ? files(p) : [p]));
  const bad = [];
  for (const f of list) {
    const text = read(f);
    for (const m of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
      const host = m[1].toLowerCase().replace(/\.$/, '');
      if (!ALLOWED.test(host)) bad.push(`${f}: ${host}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('wrangler.toml: placeholders only, SEND_ENABLED off, no test-host flag, SQLite DO', () => {
  const t = read('relay/wrangler.toml');
  assert.match(t, /SEND_ENABLED = "0"/);
  assert.ok(!/^KICK_TEST_HOSTS/m.test(t));
  assert.ok(!/^KICK_(ID|API)_BASE/m.test(t));
  assert.ok(!/CLIENT_SECRET\s*=/.test(t));
  assert.match(t, /new_sqlite_classes = \["Hub"\]/);
  assert.match(t, /example\.invalid/);
});

test('app/index.html is built from app/src (no drift)', async () => {
  const { build } = await import('../../../app/build.mjs');
  assert.equal(read('app/index.html'), build());
});

test('the shipped page has an empty Pusher key placeholder (no key committed)', () => {
  assert.match(read('app/src/app.js'), /const KICK_CHAT_APP_KEY = '';/);
});
