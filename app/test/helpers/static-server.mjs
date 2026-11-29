// app/test/helpers/static-server.mjs: serves app/ on 127.0.0.1 only (tests and `npm run dev`).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.md': 'text/plain; charset=utf-8' };

export async function startStatic({ port = 0, root = APP_DIR } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      let p = decodeURIComponent(u.pathname);
      if (p === '/') p = '/index.html';
      const file = normalize(join(root, p));
      if (!file.startsWith(root) || !/\.(html|js|md)$/.test(file) || file.includes(`${root}/test`)) { res.writeHead(404); return res.end(); }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404); res.end();
    }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const { port: p } = server.address();
  return { url: `http://127.0.0.1:${p}`, port: p, stop: () => new Promise((r) => server.close(r)) };
}
