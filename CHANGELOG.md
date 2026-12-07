# Changelog

## 3.3.0 (branch music-lanes) - Music provider lanes

### Added
- **Spotify lane** (`!spotify`, track id or open.spotify.com link), **SoundCloud lane** (`!sc`, soundcloud.com track link or `artist/track`) and
  **Jamendo lane** (`!jam <words>`, the streamer's own free client_id kept in the browser only). `!sr` routes by content to these lanes (and to the
  YouTube lane) when they exist. Strict id/path parsers; official embeds / Jamendo audio stream.
- **Approval is mandatory** for provider lanes and is enforced in the player path: unapproved requests are never embedded, played or shown on the overlay.
- CSP: each lane type adds only its own hosts (open.spotify.com, w.soundcloud.com, api.jamendo.com, prod-1.storage.jamendo.com). Copyright note per provider
  (README, lane editor, learn.html). learn.html: how a provider lane works.
- Tests: `app/test/music.test.mjs`, `app/test/music-browser.test.mjs`.

## Unreleased (approval and names)

### Pre-publish round
- `?keyUrl=` on the admin page now asks (Use this host / Ignore, https only) instead of applying silently.
- Song-lane requests never show a viewer-chosen YouTube thumbnail on stream (text only); only approved items in a YouTube lane do.
- First run without a Kick chat key shows a one-line setup hint with a README link.
- The internal live-test checklist moved out of the repo.

### Fixed
- **Approval is mandatory.** YouTube lanes no longer autoplay viewer requests: every chat request is held until the streamer approves it, the player only plays approved entries (a stored `hold:false` is ignored), and held requests are not drawn on the stream overlay.
- Per-viewer limits now use a normalized name (NFKC, case fold, invisible characters removed, look-alike letters mapped), so Unicode name variants no longer bypass them.

## 3.2.0 (2026-12-07) - Song requests, Now Playing card, learn page

### Added
- **Song request lane** (`!sr artist - title`, configurable in the lane settings and by URL: `sr`, `srmax`, `srcool`). Per-viewer
  limit (default 1 active request) and a cooldown (default 30 s), both configurable. A YouTube id or link routes to the YouTube
  lane when there is one, otherwise it stays a song with a thumbnail. `!q` is unchanged.
- **Now Playing overlay** (`?view=nowplaying`): transparent OBS page with the current song (requester, title/artist or YouTube
  thumbnail) and the next 3, live as the streamer presses Done. Optional `!song` command (`song`, `songsecs`, `pop=1`) pops the
  card for a few seconds; display only, never posts in chat. Held (unapproved) requests are never shown.
- **learn.html**: how chat flows, what each file does, three change-it-yourself exercises, fork + GitHub Pages, three AI prompts,
  safety rules and the copyright note. Linked from the app and the README. Core code is commented for learners.
- CSP: a songs lane (or the Now Playing page) adds only `img-src https://i.ytimg.com` (thumbnails); no script or frame hosts.
- Tests: `app/test/songs.test.mjs`, `app/test/songs-browser.test.mjs`, `relay/test/integration/songs-e2e.test.mjs`.

## 3.1.0 (2026-11-28) - Lanes and the YouTube lane

### Added
- **Lanes:** several queues, each with its own name, chat command, type, open/closed switch, caps and overlay
  visibility. A new install has one lane, `!q`, and behaves as before. Queue rules, pick, draw (records its lane),
  mod commands (`!next songs`), `!pos`, replies (name the lane only with more than one lane), the overlay
  (`&lane=<id>` or all lanes) and the OBS dock all work per lane.
- **YouTube lane (keyless):** `!yt` + the 11-character video id, or a YouTube link; anything invalid is ignored silently.
  Thumbnail from `i.ytimg.com`, requester and id shown (no title is fetched, no API key, no Data API). Plays through
  YouTube's embedded player: auto-advance, Skip, Remove, Pause/Resume, Volume, "can't be played here" then next,
  optional hold-for-approval (off by default), per-viewer cap, max queue length, max play minutes.
- The OBS **overlay is the player** (`&player=1`, autoplay, audio via OBS); the OBS dock controls it over the existing
  channel and shows its state. A normal tab can play too (one click to start) and yields to an overlay player in the
  same browser (one player per browser).
- The player is never recreated by list renders, chat, reconnects, settings or storage events.
- Resume after refresh/restart: now-playing entry, position and paused state are saved; finished or removed entries
  never come back.
- CSP additions (only when a YouTube lane exists): `script-src https://www.youtube.com`, `frame-src
  https://www.youtube-nocookie.com https://www.youtube.com`, `img-src https://i.ytimg.com`.

### Changed
- Storage schema v3 (`queues`, per-lane settings, `playstate`); v1/v2 data migrates into the default lane, with a backup.
- Draw history CSV has a trailing `lane` column.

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
