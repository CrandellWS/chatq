# ChatQ security

Scope: the ChatQ page (`app/`), the optional relay Worker (`relay/`) and the way
they use Kick. Report problems privately to the maintainer of the copy you use.

## What is stored where

| Data | Where | Never |
|---|---|---|
| Queue, settings, draw history | the page's `localStorage` (`chatqueue_*`) | sent anywhere |
| Kick access + refresh token, granted scopes | the page's `localStorage` (`chatq_relay_session_v1`), bound to the relay origin that created it | stored by the relay, put in a URL, logged |
| PKCE verifier and `state` | `sessionStorage`, only for the sign-in round trip, deleted after | sent before the exchange |
| Seen webhook message ids (replay protection) | the Hub Durable Object (SQLite), ids + times only | chat text, tokens |
| Client IP | an in-memory token bucket and a short SHA-256 tag on *pending* sockets | storage, logs |

The relay **sees** tokens in transit: at code exchange and refresh (Kick needs
the app's `client_secret`, which only the relay holds), and on the bearer calls it
makes for the streamer (`/me`, `/subscribe`, `/unsubscribe`, `/send`, and the
WebSocket `auth` message). It discards them after each call. `relay/src` has no
`console` call at all (a test enforces it); error bodies are short codes.

## Threat model

| Threat | Impact | Mitigation | Residual risk |
|---|---|---|---|
| Malicious page on another origin | steal tokens, use the relay | exact-match `ALLOWED_ORIGINS` (no wildcard), CORS only for allowed origins, tokens in the ChatQ origin's storage | none beyond XSS below |
| XSS in the ChatQ page | **catastrophic**: stored tokens can be read | tight CSP (`default-src 'none'`, connect-src only Kick lookup, Pusher, optional key worker and the ONE configured relay origin), every chat string rendered with `textContent`, no third-party scripts | host the page on an origin you control; any script you add to it can read tokens |
| Malicious page on an *allowed* origin | same powers as ChatQ | allow only origins you trust | by design |
| Malicious `?relay=` link | trick the streamer into a hostile relay | the main page asks before using a relay from the URL; a session only works with the relay that created it, so an existing session is never sent to a new relay; the relay's `/config` cannot point sign-in anywhere but `id.kick.com` | a streamer who accepts AND signs in again through a hostile relay is exposed (Kick's consent screen shows that app's name) |
| Malicious relay operator (hosted mode) | log tokens in transit; forge chat events; read the chat of subscribed channels; send chat if `chat:write` was granted | open source; self-host removes the operator; minimal scopes by default; `chat:write` only after a separate consent; replies off by default; revoke at Kick's connected-apps settings | you trust the operator to deploy this code unchanged. In self-host mode this threat is "yourself". |
| Leaked `KICK_CLIENT_SECRET` | attacker can impersonate the app in token exchanges | secret only in `wrangler secret`, never in files or responses (tested) | rotate: regenerate at Kick, `wrangler secret put`, streamers sign in again |
| Spoofed or replayed webhook | fake chat, fake joins | RSA PKCS#1 v1.5 SHA-256 over `id.timestamp.rawbody` with Kick's published key; 5-minute window; replayed ids refused (isolate cache + Hub SQLite); JSON parsed only after verification | depends on Kick's real format (to confirm in the first live run) |
| Stolen access token | act as the streamer within its scopes | short-lived (Kick's `expires_in`), minimal scopes; bound sockets are closed at token expiry (M4) | until expiry |
| WebSocket hijack | read another streamer's chat | token presented once as the first message (never in the URL), origin check, broadcaster derived from Kick, one Hub per broadcaster plus a defensive check on every send | none known |
| Viewer makes the bot run a command | `/ban`, `!command` for other bots | echoed text loses leading `! / \ .` and every `@`, control characters and newlines are stripped, the whole reply never starts with `!` or `/`, 500-char cap | none known |
| Reply loops / spam | bot answers itself, floods chat | own messages ignored (message id, marker, broadcaster + same text); replies never match the join command; one sender per browser (Web Locks); 1 per 2 s after a burst of 5, 20 queued max; relay limit 30/min per broadcaster; Kick 429 respected | Kick's own limits are undocumented |
| Denial of service / quota exhaustion | relay unavailable, free quota burnt | per-IP limits on every route (M1), webhook failure throttle before any work (M3), pending-socket caps and eviction (M2), body caps, fan-out cap per broadcaster, no backlog; add the WAF rule below | per-isolate counters are weaker than a real rate limiter |
| Hostile song request or username (`<img onerror>`, `<script>`, bidi, huge text) | script runs in the ChatQ origin and reads tokens | text is cleaned by `cleanText`/`cleanUser` (control and bidi characters stripped, length capped) and only ever rendered with `textContent` on the admin page, the queue overlay and the Now Playing card (no `innerHTML` anywhere in `app/src`); a thumbnail URL is built only from a validated 11-character id, never from chat text | tests: `songs.test.mjs`, `songs-browser.test.mjs`, `songs-e2e.test.mjs` |
| Song or video requests that the streamer would not want on stream | copyright strike, unwanted content | nothing plays without the streamer's explicit approval: every YouTube-lane request is held until Approve (enforced in the player, not just a default, so a stored setting cannot turn it off), and held or unapproved requests are never shown on the stream overlay or Now Playing card (the streamer's own dock lists them); copyright note in the app, README and learn.html | the streamer decides what to play |
| Request spam | flooded queue | per-viewer limit, cooldown, max queue length per lane; the `!song` card is rate limited to one pop per 2 s and changes nothing | none known |
| Provider lanes (Spotify / SoundCloud / Jamendo): hostile ids, unapproved playback, key handling | script or frame injection; unwanted audio on stream; leaked Jamendo key | ids reduced by strict parsers (22 base62; two-slug SoundCloud path; Jamendo audio only from `prod-1.storage.jamendo.com`) and re-validated on every load; embed addresses built from fixed templates and set with `.src`; requests always held and the player re-checks `held` each draw; unapproved requests are never listed on the overlay; each lane adds only its own CSP hosts; the Jamendo client_id lives only in this browser's storage (never in a URL, never exported, not in the repo) | a third-party embed runs in its own frame; Jamendo/Spotify/SoundCloud see the viewer-independent requests the streamer's browser makes |
| Supply chain | malicious package | no runtime dependencies anywhere; page has no third-party code; dev dependencies pinned (wrangler, miniflare) with a lockfile from registry.npmjs.org | the dev toolchain itself |

## Review fixes applied

| Id | Finding | Fix | Test |
|---|---|---|---|
| M1 | `/subscribe`, `/unsubscribe`, `/send` had no per-IP limit | `/me`, `/subscribe`, `/unsubscribe`, `/send` share a per-IP bucket (`RL_API_PER_MIN`, 60) on top of the per-broadcaster limits; auth routes keep `RL_AUTH_PER_MIN` | `relay/test/unit/limits.test.mjs` |
| M2 | unauthenticated sockets could crowd a broadcaster's Hub | at most `MAX_PENDING_PER_IP` (2) pending sockets per IP per Hub; a full pool (`MAX_PENDING_SOCKETS`, 10) evicts the oldest pending socket instead of refusing; a socket that authenticates closes other IPs' pending sockets when the pool is half full | `relay/test/integration/hub.test.mjs` |
| M3 | `/webhook` had no throttle | checks run cheapest first (size, headers, shapes, timestamp window, replay cache) and only then the body and RSA; every failed webhook costs the IP a token (`RL_WEBHOOK_BAD_PER_MIN`, 30) and an IP out of tokens gets 429 before any work | `limits.test.mjs`, `03-signature.test.mjs` |
| M4 | a bound socket never expired | the Hub records the token's expiry (introspect, capped by `BOUND_MAX_SECONDS`, 3600) and the DO alarm closes the socket with 4440 `token_expired`; the client refreshes and reconnects | `hub.test.mjs` |
| M5 | signature test file missing | `relay/test/unit/03-signature.test.mjs`: valid, tampered body/id/timestamp, re-serialised body, wrong key, replay, stale/future, missing headers, rotated key refetch-once, refetch flood | itself |
| L1 | a mis-set base URL could send `client_secret` elsewhere | Kick hosts pinned to `id.kick.com` / `api.kick.com`; another base only with `KICK_TEST_HOSTS=1` and a loopback URL | `kick-hosts.test.mjs` |
| L2 | send gated only by scope | `SEND_ENABLED` (default off), checked first; `/config` reports it; the page also requires `chat:write` and the streamer's switch | `send-gating.test.mjs`, `relay-client.test.mjs`, browser test |
| L3 | no .gitignore | `.gitignore` covers node_modules, .wrangler, .dev.vars, wrangler.local.toml, .env, keys | n/a |
| L4 | owner's name in README | no personal names anywhere (placeholder scan test) | `lint-config.test.mjs` |
| L5 | subscriptions left behind | see below | `hub.test.mjs`, browser test |

### Leftover subscriptions (L5)

ChatQ unsubscribes when you press Disconnect, when you sign out (even from a page
that was not connected) and, best effort, when the tab closes (`pagehide` with a
keepalive request that says `{"closing":true}`, so the closing tab's own socket
does not count as "another listener"). What can still be left behind:

- If the browser crashes or the keepalive request is dropped, the subscription
  stays at Kick. The relay answers those webhooks with 200 and drops them, so Kick
  keeps delivering and each message still costs one Worker request. Fix: open
  ChatQ, sign in, Disconnect (or Sign out).
- A second open tab keeps the subscription on purpose.
- Revoking ChatQ in Kick's connected-apps settings does not necessarily delete
  subscriptions (UNVERIFIED): check after revoking.

## Cloudflare WAF rule for /webhook (recommended)

In the Cloudflare dashboard: *Security, WAF, Rate limiting rules*, create a rule:

- If incoming requests match: `http.request.uri.path eq "/webhook"` (and the
  hostname of your Worker if it is on your own zone).
- Rate: e.g. 600 requests per 1 minute, counted per IP.
- Action: Block for 1 minute.

Choose the number above your real peak chat rate (one webhook per chat message,
for all streamers using the relay). Rate limiting rules apply to Workers on a
custom domain or route on your zone. Whether they can be applied to a bare
`*.workers.dev` hostname on the free plan was NOT verified here.

## What we do not protect against

- Anything running inside the ChatQ origin (browser extensions, your own scripts).
- A relay operator who changes the code.
- Kick changing its API or webhook format (fail-closed: chat stops, nothing leaks).
- Distributed floods beyond what per-isolate limits and your WAF rule can absorb.
