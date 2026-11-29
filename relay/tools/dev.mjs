// relay/tools/dev.mjs: the whole thing locally, OFFLINE, on 127.0.0.1 only:
//   mock Kick   http://127.0.0.1:8802   (fake credentials, auto-approving sign-in)
//   relay       http://127.0.0.1:8801   (Miniflare, KICK_TEST_HOSTS=1, SEND_ENABLED=1)
//   ChatQ page  http://127.0.0.1:8803/index.html?relay=http://127.0.0.1:8801
// Send a fake signed chat message:
//   curl -X POST http://127.0.0.1:8802/__mock/send-webhook -H 'content-type: application/json' \
//     -d '{"target":"http://127.0.0.1:8801/webhook","content":"!q hello"}'
// Ports can be changed with MOCK_PORT / RELAY_PORT / APP_PORT. Nothing here contacts the internet.
import { startMockKick } from '../../mock-kick/mock-kick.js';
import { startWorker } from './miniflare-runner.mjs';
import { startStatic } from '../../app/test/helpers/static-server.mjs';

const MOCK_PORT = Number(process.env.MOCK_PORT || 8802);
const RELAY_PORT = Number(process.env.RELAY_PORT || 8801);
const APP_PORT = Number(process.env.APP_PORT || 8803);
const app = `http://127.0.0.1:${APP_PORT}`;
const clientId = 'dev-client-id';
const clientSecret = 'dev-secret-not-real';
const mock = await startMockKick({ port: MOCK_PORT, clients: { [clientId]: { secret: clientSecret, redirectUris: [`${app}/index.html`] } } });
const worker = await startWorker({ port: RELAY_PORT, bindings: {
  KICK_CLIENT_ID: clientId, KICK_CLIENT_SECRET: clientSecret, REDIRECT_URI: `${app}/index.html`, ALLOWED_ORIGINS: app,
  KICK_ID_BASE: mock.url, KICK_API_BASE: mock.url, KICK_TEST_HOSTS: '1', SEND_ENABLED: '1',
} });
const web = await startStatic({ port: APP_PORT });
process.stdout.write(`mock Kick ${mock.url}\nrelay     ${worker.url}\nChatQ     ${web.url}/index.html?relay=${encodeURIComponent(worker.url)}\n` +
  `replies the relay sends are recorded by the mock: curl ${mock.url}/__mock/requests\nCtrl+C to stop.\n`);
const stop = async () => { await worker.stop().catch(() => {}); await mock.stop().catch(() => {}); await web.stop().catch(() => {}); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
