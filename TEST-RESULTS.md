# Test results

Run on 2026-11-28 (lanes and YouTube lane added the same day), local machine, fully offline (mock Kick on 127.0.0.1; headless
Chrome with every non-loopback hostname blocked). Nothing was deployed; no real
Kick, Pusher, Cloudflare or OBS was contacted.

Command (from `relay/`): `taskset -c 4-5 nice -n 15 npm test`
(= build check + `node --test --test-concurrency=1 --test-force-exit` over
`app/test`, `relay/test/unit`, `relay/test/integration`).

Tools: Node 22.22.1, wrangler 4.169.0, miniflare 5.20261127.0-beta (workerd),
Google Chrome 155.0.8059.84 headless.

**Final run: 120 tests, 120 PASS, 0 FAIL, 0 skipped (85 s; 81 before lanes + 39 new). In-page self-test 130/130 (115 before + 15 new). `app/index.html` matches its sources.**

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


### Lanes and YouTube lane: pure logic (`app/test/lanes.test.mjs`, 16; `app/test/playqueue.test.mjs`, 16)
- default install = one lane `!q`; zero/invalid lane lists become the default lane; unique ids and commands, at most 8; prototype-name ids refused
- command routing across 3 lanes (case-insensitive, prefix-safe, one lane per message); lane add/update/remove validation (unique, format, mod words, type fixed, never zero lanes)
- per-lane rules: own spot per viewer per lane, replace in place, per-lane caps, closed, done/clear per lane; per-lane draw records and previous winners
- migration v2 -> v3 (single queue becomes the default lane; v3 round trip; deleted-lane queues dropped; garbage playstate ignored; positions absent is safe)
- replies name the lane only when given (`{lane}` or a suffix)
- YouTube parsing: valid ids, 18 URL shapes, ~35 rejects (junk, look-alike hosts, user:pass@, ports, wrong lengths, trailing punctuation, percent-encoding, Cyrillic look-alike); YouTube lane joins (invalid ignored, per-viewer cap, replace in place, never the playing video, max queue, hold)
- play-queue state machine with a fake player and fake clock: auto-advance, skip, remove (button and from another tab), error-skip with code, approval hold, max play time, pause/resume, blocked-autoplay click state, volume, player unavailable (nothing burned)
- **quiet player:** 200 queue mutations / settings saves / syncs during playback = zero player load, stop, play or pause calls
- persistence: position saved about every 5 s and on pause/skip/flush; reload mid-video restores entry + position (cued "Click to resume" for a tab, autoplay for OBS, paused kept); finished, removed and held entries never come back; empty queue
- remote protocol (validated commands, status reflected back) and the one-player rule (overlay beats admin, lowest id among equals, stale ignored)

### Lanes and YouTube lane: headless Chrome, network blocked (`app/test/lanes-browser.test.mjs`, 7)
- page loads with no exceptions and no browser errors with zero, one and three lanes (tabs only with 3; routing through the real page; overlay shows 3 lane blocks, or 1 with `&lane=`; CSP unchanged without a YouTube lane)
- YouTube lane renders thumbnail `<img>` markup (`i.ytimg.com`), a player container and the player frame (`youtube-nocookie.com/embed/<id>`, referrerpolicy set); the CSP is exactly the documented one; junk ignored; the only failed requests are the blocked YouTube ones
- **iframe node identity unchanged** (and exactly one load) across 25 rounds of chat, reconnects, settings saves, tab switches, removals and storage events
- reload resume in a real page (entry + position; a removed entry is not resurrected; empty queue)
- remote protocol between an overlay (player) and a dock in one browser context: Skip, Volume, Remove from the dock act on the overlay and its state shows in the dock; an admin page asked to play locally does not start a second player and acts as a remote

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
- **Real YouTube playback: NOT TESTED.** Nothing contacted YouTube (names blocked). Not verified against the live service: that the IFrame API script and player frame load under the stated CSP (the API script may need another host: the console names it), that an embed with `referrerpolicy="strict-origin-when-cross-origin"` plays from your page's origin, the real player state/error codes (0, 1, 2, 5, 100, 101, 150, 153) and autoplay behaviour, the "Click to start/resume" state in a real tab, volume, and that resuming at a saved position works. In the browser tests the player API fails to load by design, so the in-page "quiet player" check proves frame identity and a single load, while the no-load-calls proof is the fake-player test.
- **OBS** with the YouTube lane (browser source autoplay, audio in the OBS mixer, the dock controlling the overlay across a real OBS profile): NOT TESTED; the dock/overlay protocol was tested between two pages of one headless Chrome context.
- **OBS**: overlay in OBS's browser, OBS dock sharing storage with the overlay (needed for signed-in replies from inside OBS): UNVERIFIED.
- **Browser keepalive unsubscribe on tab close** (`pagehide` + preflighted keepalive request): not exercised by the tests (sign-out and Disconnect paths are).
- **Web Locks single-sender with two tabs in one browser**: logic present, not tested with two tabs.
- Layout/visual checks at phone width, and of the lane tabs, lane editors, Now playing panel and the overlay with a video (no screenshots were reviewed).

## v3.2.0 addendum (2026-12-07): song requests, Now Playing, learn page

Full suite under `taskset -c 6-11`: 137 tests, 0 failures (120 before). New: `app/test/songs.test.mjs` (9: parsing, YouTube-id routing,
per-viewer limit, cooldown, hostile text, `!song` setting), `app/test/songs-browser.test.mjs` (7, headless Chrome: Now Playing follows Done,
limits through the page, XSS payloads in text and usernames on the admin page, queue overlay and card, thumbnail CSP, `!song` pop, URL
parameters, learn.html with 0 console errors), `relay/test/integration/songs-e2e.test.mjs` (signed mock-Kick webhooks to the real page;
nothing is posted to Kick). Live, read-only: a headless page subscribed to Kick's public feed for chatroom 23605326 (key from the
published key file): lookup/socket/subscription ok, 0 exceptions, 0 console errors, nothing sent. NOT tested: real YouTube thumbnails
(network blocked in tests), OBS itself, a live viewer typing `!sr`.
