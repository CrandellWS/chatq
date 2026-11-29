// relay/tools/miniflare-runner.mjs
// Runs the relay Worker locally under Miniflare (workerd), OFFLINE:
//   - reads compatibility_date, [vars] and the DO binding from wrangler.toml
//     (parsed with wrangler's own config reader),
//   - `cf: false` so Miniflare does NOT fetch the Request.cf object from Cloudflare,
//   - dev registry disabled, binds to 127.0.0.1 only.
// Used by `npm run dev` and by the tests. This is NOT a deploy and contacts nothing.
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';
import { unstable_readConfig } from 'wrangler';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function readWranglerConfig(configPath = join(ROOT, 'wrangler.toml')) {
  return unstable_readConfig({ config: configPath }, { hideWarnings: true });
}

class CaptureLog extends Log {
  constructor(sink, level) {
    super(level);
    this.sink = sink;
  }
  log(message) {
    this.sink.push(String(message));
  }
}

function workerModules() {
  const files = readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.js') && f !== 'index.js');
  return ['index.js', ...files].map((f) => ({ type: 'ESModule', path: join(ROOT, 'src', f) }));
}

/**
 * @param {object} o
 * @param {Record<string,string|number>} o.bindings  overrides for [vars] + secrets
 * @param {number} [o.port]
 * @param {string} [o.persistDir]  DO SQLite files land here (for persistence scans)
 * @param {string[]} [o.logs]      every Miniflare log line and Worker console line
 */
export async function startWorker(o = {}) {
  const cfg = readWranglerConfig();
  const logs = o.logs || [];
  const dob = cfg.durable_objects.bindings.find((b) => b.name === 'HUB');
  const sqlite = cfg.migrations.some((m) => (m.new_sqlite_classes || []).includes(dob.class_name));
  const build = () => {
    const opts = convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: o.port ?? 0,
      cf: false,
      log: new CaptureLog(logs, LogLevel.DEBUG),
      handleStructuredLogs: (l) => logs.push(`[worker] ${JSON.stringify(l)}`),
      workers: [{
        name: cfg.name,
        modules: workerModules(),
        modulesRoot: join(ROOT, 'src'),
        compatibilityDate: cfg.compatibility_date,
        bindings: { ...cfg.vars, ...(o.bindings || {}) },
        durableObjects: { [dob.name]: { className: dob.class_name, useSQLite: sqlite } },
      }],
    });
    opts.enableDevRegistry = false;
    if (o.persistDir) opts.resourcePersistencePath = o.persistDir;
    return opts;
  };
  const mf = new Miniflare(build());
  const url = await mf.ready;
  return {
    mf,
    url: url.href.replace(/\/$/, ''),
    logs,
    async restart() {
      await mf.setOptions(build());
      await mf.ready;
    },
    async stop() {
      await mf.dispose();
    },
  };
}
