# Changelog

## 3.0.0 (2026-11-28) - ChatQ with optional Kick sign-in and replies

First release of this repository. It brings together two reviewed drafts:
ChatQ v2 (single-file chat queue + OBS overlay) and the Kick relay Worker.

### Added
- **Chat sources:** the public chat feed (no sign-in, read-only, unchanged default)
  and **Kick sign-in (relay)**: chat from Kick's signed `chat.message.sent`
  webhooks, with Kick's own subscriber/moderator/broadcaster badges. Mod
  commands use those badges when signed in.
- **Reply in chat** (default OFF): replies to joins (`@user you're #N in the
  queue`), to bare/repeated joins, to `!pos`, and announces picks and draw
  winners. Editable templates with `{user} {pos} {count} {text}`. Rate limit
  1 per 2 s with a burst of 5, at most 20 waiting (oldest dropped), position
  replies combined, 429 pauses for Retry-After. Max 500 characters, one line,
  viewer text neutralised so it can never issue a command, own messages ignored
  (message id, marker, broadcaster + same text). One sender per browser (Web
  Locks). A large banner while replies are on.
- **relay/**: Cloudflare Worker + Hub Durable Object (SQLite), hosted or
  self-hosted by configuration only. Review fixes M1 to M5 and L1 to L5 (see
  SECURITY.md).
- **mock-kick/**: local mock of Kick OAuth, API, public key, signed webhooks
  and chat send.
- Tests: unit tests (node:test), Miniflare integration tests, and a headless
  Chrome end-to-end test. Results in TEST-RESULTS.md.
- Docs: README, SELF-HOST, SECURITY, LIVE-TEST.

### Changed (from the drafts)
- index.html is built from `app/src/*.js` by `app/build.mjs` (still one file).
- ChatQ uses the relay in proxy mode only (keeps the page CSP to one extra origin).
- A relay session is bound to the relay origin that created it.
- The browser refuses a relay whose `/config` points sign-in anywhere but `id.kick.com`.
- `/unsubscribe` takes `{"closing":true}` so a closing tab does not keep its own subscription alive.
- Draft's `key-worker/`, demo page, setup and deploy scripts are not included.
