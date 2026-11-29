// app/build.mjs: inlines src/*.js into index.html (ChatQ ships as ONE file).
// Usage: node app/build.mjs        (writes app/index.html)
//        node app/build.mjs --check (exit 1 if app/index.html is out of date)
// No dependencies. The test suite runs --check so the shipped file always matches the sources.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
export function build() {
  const tpl = readFileSync(join(DIR, 'src', 'index.template.html'), 'utf8');
  return tpl.replace(/\/\*@inline (src\/[a-z0-9-]+\.js)\*\//g, (m, rel) => {
    const code = readFileSync(join(DIR, rel), 'utf8');
    if (/<\/script/i.test(code)) throw new Error(`${rel} contains a closing script tag`);
    return code.replace(/\n$/, '');
  });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = build();
  const target = join(DIR, 'index.html');
  if (process.argv.includes('--check')) {
    let cur = '';
    try { cur = readFileSync(target, 'utf8'); } catch { cur = ''; }
    if (cur !== out) { process.stderr.write('app/index.html is out of date: run node app/build.mjs\n'); process.exit(1); }
    process.stdout.write('app/index.html is up to date\n');
  } else {
    writeFileSync(target, out);
    process.stdout.write(`wrote ${target} (${out.length} bytes)\n`);
  }
}
