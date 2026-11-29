// Loads the app's inlined source files (app/src/*.js) into a fresh VM context,
// the same way the browser runs them (classic scripts defining globals).
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

export function load(files, extra = {}) {
  const ctx = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, TextEncoder, TextDecoder,
    crypto: globalThis.crypto, btoa, atob, Promise, Date, Math, JSON, Map, Set, Array, Object, Number, String, RegExp, Error,
    ...extra,
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(readFileSync(join(SRC, f), 'utf8'), ctx, { filename: f });
  return ctx;
}
