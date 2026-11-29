# Test results

Run on 2026-11-28, local machine, fully offline (mock Kick on 127.0.0.1; headless
Chrome with every non-loopback hostname blocked). Nothing was deployed; no real
Kick, Pusher, Cloudflare or OBS was contacted.

Command (from `relay/`): `taskset -c 0-3 nice -n 15 npm test`
(= build check + `node --test --test-concurrency=1 --test-force-exit` over
`app/test`, `relay/test/unit`, `relay/test/integration`).

Tools: Node 22.22.1, wrangler 4.169.0, miniflare 5.20261127.0-beta (workerd),
Google Chrome 155.0.8059.84 headless.

**Final run: 81 tests, 81 PASS, 0 FAIL, 0 skipped (44.7 s). In-page self-test 115/115. `app/index.html` matches its sources.**

## PASS (seen passing in the final run)

### App: queue logic (`app/test/core-queue.test.mjs`, 6)
- join order and positions; repeat joins keep the place (unchanged/updated); duplicate message id
- closed queue refuses chat joins, full queue refuses; join command matching
- replies OFF by default (only `true` turns them on); relay URL is an origin (https, http only on loopback)
- templates sanitised (one line, no leading command character)

### App: replies (`app/test/replies.test.mjs`, 11)
- placeholders `{user} {pos} {count} {text}`; command injection (`/ban`, `!q`, `\/`, `.ban`, newline, zero-width, `@` forms) can never start a reply
- one line, at most 500 characters including the marker, never starts with `!` or `/`; multiple winners
- rate limit: burst 5 then 1 per 2 s; queue cap 20 with oldest dropped; coalescing per viewer and into one combined message; position computed at send time; 429 pauses for Retry-After
- self-guard: own replies recognised by message id, by marker, and by broadcaster + same text (a viewer copying the text is not mistaken for the bot); no reply matches the join command

### App: sign-in client (`app/test/relay-client.test.mjs`, 9)
- PKCE S256 RFC 7636 Appendix B vector; authorize URL (Kick host, challenge of the stored verifier, state, default scopes)
- state mismatch rejected with no exchange; verifier/state single use
- a relay pointing sign-in at another host is refused; a session is bound to the relay that created it (no token sent to another relay)
- client-side send gating (switch, `chat:write`, relay `send_enabled`); "Allow replies" starts a new consent with `chat:write`; normalized event shape

### App in headless Chrome (`app/test/selftest-browser.test.mjs`, 2)
- in-page self-test **115/115** (v2's 113 with the CSP check updated for the relay origin, plus 2 new)
- admin and overlay views boot with no uncaught errors

### Relay unit, plain Node against the mock (`relay/test/unit`, 40)
- **M5** `03-signature.test.mjs` (13): signed-string format; valid; tampered body; tampered id / timestamp; re-serialised body rejected; wrong key; replay (409); stale, future and stale-epoch (400, no key fetch); epoch accepted; each missing header; rotated key = exactly one refetch then success; flood of 25 bad signatures causes at most 1 key fetch; PEM raw / JSON envelope
- **M1** (5): `/me`, `/subscribe`, `/unsubscribe`, `/send` return 429 per IP with no Kick call; auth routes keep their own limit
- **M3** (2): failed webhooks use up the IP's budget, then 429 before any key/crypto work, other IPs unaffected; valid deliveries cost nothing
- **L1** (3): defaults are the Kick hosts; any other base refused unless `KICK_TEST_HOSTS=1` + loopback; a mis-set `KICK_ID_BASE` makes no outbound request and never returns the secret
- **L2** (5): `SEND_ENABLED` unset / "0" / "false" / other = off, refused before any token check or Kick call; on + no `chat:write` = 403; both open = exactly one send, `type:"user"`, the token owner's own channel even when the body asks for another; empty / >500 refused; Kick 429 passed through with Retry-After
- origin allow-list (no wildcard), 413, 415, empty 404, security headers
- lint: no `console.*` anywhere in `relay/src`; the browser client has none and never puts a token in a URL; client/relay/mock Kick details agree; placeholder scan (no real hosts or ids); `wrangler.toml` placeholders only, `SEND_ENABLED="0"`, no test flag; built page matches sources; Pusher key placeholder empty
- hub helpers: attachment shape never holds a token; expiry rule

### Relay integration under Miniflare (`relay/test/integration/hub.test.mjs`, 9)
- isolation: A's events only to A, B's only to B; rebind attempts ignored; two tabs both receive
- A's token on B's hub = 4403; invalid token = 4401; never-authenticated socket closed by the alarm (4408); 6th socket = 4429
- **M2**: third pending socket from one IP refused; a full pending pool evicts the oldest instead of refusing; the real broadcaster binds and evicts the other IPs' pending sockets
- **M4**: bound socket closed at token expiry (`token_expired`, 4440) and gets no later events; the ChatQ client refreshes and reconnects by itself and chat keeps flowing
- no token material (access, refresh, code, verifier, client secret) in any Durable Object storage file or any Worker/Miniflare log line

### End to end: real page + Worker + Hub (Miniflare) + mock Kick + headless Chrome (`e2e-browser.test.mjs`, 4)
- sign in through the mock's consent page; one chat subscription created; Reply switch disabled until **Allow replies** (re-consent requests `chat:write`); no banner while off; **REPLIES ON** banner after switching on
- mock sends a signed `!q song`: the page shows `chatter_c` / `song`; **exactly one** reply is POSTed to the mock: `@chatter_c you're #1 in the queue` (+ marker), `type:"user"`, broadcaster 1001
- Kick's echo of that reply (with and without the marker) is ignored: still one reply
- subscription still present after the consent round trip
- `!pos`, *Pick random* and *Draw* each give exactly one reply with the expected text; a viewer's `!q /ban streamer_a` gets a normal reply; no reply starts with `!` or `/`; no extra replies
- a second broadcaster in a separate browser profile never sees the first one's chat, and vice versa; no uncaught page errors
- no token in the page DOM or console
- **L5**: signing out removes that broadcaster's subscription and revokes at Kick; the other broadcaster stays subscribed

### Other
- `npm run dev` smoke test: mock :8802, relay :8801, page :8803 all on 127.0.0.1; `/config`, page and a signed webhook answered; stopped afterwards.

## Failures seen during development (fixed, and what they were)
- End-to-end test failed in 4 of 7 runs before the fix: a slower, older relay-status refresh could finish after a newer one and briefly disable the Reply switch, so the click was lost. Fixed in the app (only the newest refresh is applied) and the test now also waits for the connected state. Every run after the fix passed (7 runs, including both full-suite runs).
- Hub expiry test: the client waited for a close frame that Miniflare delivers late; the client now reconnects on the `token_expired` message itself.

## NOT RUN (and why)
- Anything against **live Kick** (all of [LIVE-TEST.md](LIVE-TEST.md)): no Kick app was touched or created, by instruction.
- **`wrangler dev`** itself: integration tests use Miniflare (the same workerd runtime wrangler dev uses) driven from Node, offline. `wrangler dev`, `wrangler login`, `wrangler deploy`, `wrangler secret put`, any tunnel: not run, by instruction.
- **Cloudflare free-plan limits / real CPU accounting**, WAF rule: needs a deployment.
- **Pusher (public feed) path against real Kick**: not re-run here; v2's live check earlier tonight is the evidence. Its code is unchanged apart from source selection.
- **OBS**: overlay in OBS's browser, OBS dock sharing storage with the overlay (needed for signed-in replies from inside OBS): UNVERIFIED.
- **Browser keepalive unsubscribe on tab close** (`pagehide` + preflighted keepalive request): not exercised by the tests (sign-out and Disconnect paths are).
- **Web Locks single-sender with two tabs in one browser**: logic present, not tested with two tabs.
- Layout/visual checks at phone width.
