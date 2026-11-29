# ChatQ

A free, open-source chat queue for Kick streamers. Viewers type `!q` (plus a song,
a game name, anything) in chat and land in a list you run from a web page or an
OBS dock; an OBS overlay shows the queue on stream. Includes a verifiable giveaway
draw, CSV export and optional mod commands.

ChatQ is one HTML file (`app/index.html`). It needs no account, no server and no
build to use.

## Two ways to run it

| | **No sign-in (default)** | **Sign in with Kick (optional)** |
|---|---|---|
| Setup | Type your channel name. That's it. | A relay URL, then click *Sign in with Kick*. |
| How chat arrives | Kick's public chat feed (the same feed kick.com uses) | Kick's official signed webhooks, through a small relay |
| Badges (sub / mod) | Read from the public feed; ChatQ cannot verify them | Kick's own, from signed events |
| Can post in chat | **Never** | Only if you turn on **Reply in chat** (off by default) |
| Who sees your login | Nobody: there is no login | The relay sees your tokens *in transit* (see below) |
| Third party | None | The relay operator, unless you run your own relay |

### No sign-in (read-only)

Open `app/index.html` (or wherever it is hosted), type your Kick channel name,
press Connect. The public feed needs Kick's public Pusher chat key, which Kick
rotates now and then. The published file deliberately ships with an **empty**
key: see the next section. Nothing else changed in this mode since ChatQ v2.

### Kick chat key (when it rotates)

The public feed is Pusher, the same way Kick's own website reads chat. It needs
Kick's public Pusher **app key**: not a secret (every visitor's browser uses it),
but Kick changes it from time to time. Symptom: "Kick changed its chat key"
(Pusher error 4001), or no key set at all.

Get the current key: open a live channel on kick.com, press F12, *Network*, *WS*
filter, reload; in the connection to `ws-us2.pusher.com/app/...` the part
between `/app/` and `?` is the key. Put it in ChatQ: *Settings, Kick chat key*,
or `&key=THEKEY` on the overlay URL, or (for your own copy) set
`const KICK_CHAT_APP_KEY = 'THEKEY';` in `app/src/app.js` and rebuild. If Kick
moves chat off Pusher us2, ChatQ needs a code update. With *Sign in with Kick*
no Pusher key is needed.

### Sign in with Kick (real badges, replies)

1. In *Kick sign-in (optional)*, set **Relay URL** to a relay you trust (your own,
   see [SELF-HOST.md](SELF-HOST.md)), and reload the page once so its security
   policy allows that one origin.
2. Click **Sign in with Kick**, approve on kick.com. ChatQ now reads your chat
   through the relay. By default it asks Kick only for `user:read`,
   `channel:read` and `events:subscribe`.
3. To let ChatQ answer in chat, click **Allow replies**: Kick asks you again,
   this time including `chat:write`. Then tick **Reply in chat**. A large red
   **REPLIES ON** banner stays at the top of the page while it is on, with a
   *Turn replies off* button.

Replies are sent only when all four switches agree: you are signed in, your
sign-in includes `chat:write`, the relay operator has `SEND_ENABLED=1`, and your
*Reply in chat* switch is on.

### What the replies do

| Event | Default template |
|---|---|
| Someone joins | `@{user} you're #{pos} in the queue` |
| Bare or repeated join | `@{user} you're already #{pos} in the queue` |
| `!pos` | `@{user} you're #{pos} of {count} in the queue` |
| `!pos` from someone not in the queue | `@{user} you're not in the queue` |
| *Pick random* | `@{user} you're up!` |
| Giveaway draw | `Winner: @{user}` |
| Join while closed | `@{user} the queue is closed right now` (only if you tick it) |

Placeholders: `{user}`, `{pos}`, `{count}`, `{text}`. An empty template turns
that reply off. Limits: at most 1 reply every 2 seconds after a burst of 5, at
most 20 waiting (the oldest is dropped), several position replies are combined
into one message (`@a #1, @b #2 (2 in the queue)`), Kick's 429 pauses ChatQ for
the Retry-After time. Every reply is one line and at most 500 characters. Text a
viewer typed is cleaned before it is echoed: no leading `!` `/` `\` `.`, no `@`,
no control characters, so nobody can make ChatQ type a command. ChatQ never
answers its own messages (recognised by Kick message id, an invisible marker,
and "from the broadcaster with the same text"). If two ChatQ tabs are open in one
browser, only one of them sends.

## The honest token statement

With sign-in, your Kick tokens are stored **in your browser only** (localStorage
of the ChatQ page). The relay necessarily **sees them in transit**: when you sign
in (code exchange), when they refresh, and on the calls it makes for you
(checking who you are, subscribing to your chat, sending a reply), because Kick
requires the app's `client_secret` for the exchange and only the relay holds it.
The relay code never stores or logs them: no storage writes, no `console` calls
at all, error replies are short codes only. You still have to trust whoever runs
the relay to run this code unchanged. **Self-hosting removes that third party**:
you register your own Kick app and run your own copy of the relay on your own
free Cloudflare account ([SELF-HOST.md](SELF-HOST.md)).

## Repository

```
app/            ChatQ page. index.html is built from app/src by app/build.mjs (one file, no dependencies)
  src/          core.js (queue), replies.js (reply logic), kick-relay-client.js (sign-in), app.js (UI)
  test/         unit tests + in-page self-test in headless Chrome
relay/          Cloudflare Worker + Hub Durable Object (SQLite), wrangler.toml with placeholders only
  test/         unit tests (Node) and integration tests (Miniflare + mock Kick + headless Chrome)
mock-kick/      local mock of Kick: OAuth, users, subscriptions, public key, signed webhooks, chat send
```

How it fits together:

```
 viewer types "!q song" in Kick chat
        |
   Kick --(signed webhook: chat.message.sent)--> relay /webhook --verify--> Hub (one per broadcaster)
                                                                              |
 streamer's browser  <--------------- WebSocket (token shown once, then discarded) ---+
   ChatQ page: adds "song" to the queue, then (if Reply in chat is on)
        --POST /send--> relay --POST /public/v1/chat--> Kick: "@viewer you're #3 in the queue"
```

## Develop and test (offline)

```bash
cd relay
npm ci                 # wrangler + miniflare, pinned; lockfile from registry.npmjs.org
npm test               # build check, unit, Miniflare integration, headless Chrome end to end
npm run dev            # mock Kick :8802, relay :8801, ChatQ :8803, all on 127.0.0.1
```

`app/index.html` is generated: edit `app/src/*` and run `node app/build.mjs`.
The test suite fails if the two drift.

## Limits and unknowns

- Chat only flows while a ChatQ page is open; there is no backlog.
- The relay's Kick API details (users endpoint, introspect, subscription list and
  delete shapes, webhook timestamp format, badge payload) follow Kick's docs and
  best guesses; every guess is marked `UNVERIFIED` in `relay/src/kick.js`. The
  first live run must check them: [LIVE-TEST.md](LIVE-TEST.md).
- One Kick app has one webhook URL and an unverified app can hold 1,000
  `chat.message.sent` subscriptions.
- Cloudflare free plan: 100,000 Worker requests a day; every chat message in a
  subscribed channel is one webhook request. Durable Object free-plan limits were
  not verified here: check the Cloudflare dashboard.
- Results of every test, and what was not tested: [TEST-RESULTS.md](TEST-RESULTS.md).

License: MIT ([LICENSE](LICENSE)).
