# ChatQ

**Use it now (free, no install):** https://crandellws.github.io/chatq/app/  
**Learn how it works:** https://crandellws.github.io/chatq/app/learn.html  
**Now Playing overlay for OBS:** https://crandellws.github.io/chatq/app/?view=nowplaying

A free, open-source chat queue for Kick streamers. Viewers type `!q` (plus a song,
a game name, anything) in chat and land in a list you run from a web page or an
OBS dock; an OBS overlay shows the queue on stream. Includes a verifiable giveaway
draw, CSV export and optional mod commands. Several queues ("lanes") are optional, and a
**YouTube lane** plays the videos viewers request (`!yt` + the video's 11-character code), with no API key.

ChatQ is one HTML file (`app/index.html`). It needs no account, no server and no
build to use.

New here, or want to make your own? **[Learn how ChatQ works](app/learn.html)** (plain English: how chat flows, what each
file does, three small exercises, a free GitHub Pages link, and AI prompts that work on these files). Song requests
(`!sr`) and an OBS **Now Playing** card are described below.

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

## Lanes (several queues)

A new install has **one lane** with the chat command `!q`, exactly the queue ChatQ always had. In *Lanes* (under
Settings) you can add more. Each lane has its own **name**, its own **chat command** (starts with `!`, unique,
not a mod command word while mod commands are on), a **type**, its own open/closed switch, its own caps and its
own overlay visibility. At least one lane always exists; the first lane is the *default lane*.

- Queue rules are per lane: one open spot per viewer **per lane** (typing the command again replaces the text in
  place), done / remove / clear / pick random / the giveaway draw all act on the lane you are looking at (tabs
  above the list appear when there is more than one lane). A draw records its lane; "exclude previous winners"
  only looks at that lane's earlier draws.
- Mod commands (when enabled) act on the default lane, or on the lane you name: `!next`, `!next songs`
  (the lane's name, id or command all work), `!close yt`. `!pos` answers for the lane you are in, or `!pos songs`.
- Replies (Kick sign-in + *Reply in chat*) name the lane **only when there is more than one**: either where the
  template says `{lane}` or as a ` (Name)` suffix. Replies for different lanes are never merged into one message.
- The overlay shows **all lanes** (those with *Show in the all-lanes overlay*), or one lane with `&lane=<id>`.
  *Show it on stream (OBS)* has an "Overlay shows" choice that writes the URL for you. The OBS dock
  (`?view=remote`) has the same lane tabs and controls.
- Saved data moves to schema v3 on first load: your existing queue becomes the default lane's queue, settings keep
  their values, and a copy of the old data is kept (`chatqueue_backup_v2`).

## YouTube lane (keyless)

Add a lane of type **YouTube** (suggested command `!yt`). Viewers type **`!yt` and the 11-character code from the
video's address** (the part after `v=` in `youtube.com/watch?v=dQw4w9WgXcQ`, or after `youtu.be/`). Pasted links also
work when chat lets them through: `watch?v=`, `youtu.be/`, `shorts/`, `embed/`, `live/`, with extra parameters. Anything
that is not a valid id (`[A-Za-z0-9_-]{11}`, exactly 11, no trailing punctuation, only real YouTube hosts) is ignored
silently.

There is **no YouTube Data API, no API key, no search and no metadata service**. An entry shows the viewer name, the
id and the thumbnail from `https://i.ytimg.com/vi/<id>/hqdefault.jpg`. No title is fetched. Playback is YouTube's own
embedded player (IFrame Player API from `https://www.youtube.com/iframe_api`, frame on
`https://www.youtube-nocookie.com/embed/<id>`).

**Safety:** the videos are whatever your viewers send. You are responsible for what plays on your stream (copyright,
Kick's and YouTube's rules). **Approval is always required** (there is no setting to turn it off): every viewer request waits in your dock with an
*Approve* button (or *Approve all*), plays nothing and is not shown on the stream overlay or Now Playing card until you
approve it. Only entries you approve, or add by hand, ever play, whatever a saved settings file says. Limits against spam: videos per
viewer at a time (default 1: a new request replaces the viewer's waiting one, but never the video that is playing),
max videos in the queue, and an optional max play time per video in minutes (0 = no limit; checked against the player's
current time, no API needed).

The player plays the first entry and **auto-advances** when a video ends; **Skip** (next), **Remove**, **Pause/Resume**
and **Volume** are in the *Now playing* panel and in the OBS dock. A finished or skipped entry is marked done. A video
that cannot be embedded, or any player error, shows "can't be played here" for a moment, is marked done and the next one
starts by itself. Updates (new requests, removals, other lanes, settings, chat reconnects) never reload or restart the
player: its frame is created once per lane and only the play-queue state machine (`app/src/youtube.js`) tells it to load,
pause or stop, and only on explicit actions (a video ending, Skip, Remove of the playing entry, Pause/Resume, an error,
the max play time).

### Where it plays: the OBS overlay (recommended)

The honest limit of a static page: **a normal Chrome tab and an OBS browser source are different browsers.** They
cannot talk to each other (no shared storage, no BroadcastChannel) without a relay, which ChatQ deliberately does not
need for this. So the **overlay is the player and the controls must be an OBS dock**, in the same OBS:

1. Browser source, URL = the **Overlay URL** from *Show it on stream (OBS)* with *Overlay shows* set to your YouTube
   lane. It looks like
   `https://YOUR-CHATQ-PAGE/index.html?channel=YOU&lane=<id>&yt=1&player=1&admin=false&bg=transparent&...`
   (`player=1` makes this overlay host the player; so does the lane setting *Play in the OBS overlay*). Size it as large as
   you want the video on screen (16:9).
2. In that browser source's properties: **Control audio via OBS: ON** (the video's sound then appears in OBS's Audio Mixer
   and is controlled there), **Shutdown source when not visible: OFF**, **Refresh browser when scene becomes active: OFF**
   (either of those two would stop or restart the video). OBS browser sources may autoplay with sound, so no click is
   needed: once you have approved a video it starts by itself and the queue auto-advances through approved videos.
3. Dock: *Docks, Custom Browser Docks*, URL = the **Controls URL** (`https://YOUR-CHATQ-PAGE/index.html?view=remote&yt=1`).
   The dock gets Skip, Remove, Pause/Resume, Volume, Approve and the held list, sends them to the overlay over
   `BroadcastChannel` (same OBS = same browser profile), and shows what the overlay reports: now playing, position,
   errors. Lane settings (caps, ...) are edited in the dock too.
4. The overlay shows a compact *Now playing* line (requester, id) under the video and the next entries in its list.

**Resume after a refresh, restart or reboot:** lanes, entries and settings live in the browser's storage; for the
YouTube lane the now-playing entry, its position (saved about every 5 s and on pause, skip and when the page is hidden)
and paused/playing are saved too. After a reload the same video comes back at that position and, in OBS, plays on by
itself; in a normal tab browsers insist on a fresh click, so it shows **Click to resume** and then keeps auto-advancing.
Finished entries are never replayed, and an entry removed in another tab while this one was closed does not come back.
If storage is blocked ChatQ falls back to memory (nothing survives a reload; a notice says so).

### Playing from a normal browser tab (no OBS)

On the main page, *Now playing* has **Play in this browser**. Browsers block sound until you have clicked on the page, so
it shows **Click to start the player** once; after that click auto-advance works. If an overlay in the same browser
already announces a player, the page does **not** start a second one and acts as a remote instead (one player per browser:
an overlay beats an admin page).

### Content security policy

ChatQ writes its own strict CSP. Without a YouTube lane it is exactly what it was before lanes. **Only when a saved lane
has type YouTube (or the URL has `yt=1`)** it adds three things and nothing else:

```
default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com; style-src 'unsafe-inline';
connect-src https://kick.com wss://ws-us2.pusher.com [your own key worker / relay origins, if configured];
frame-src https://www.youtube-nocookie.com https://www.youtube.com; img-src data: https://i.ytimg.com;
base-uri 'none'; form-action 'none'
```

(`script-src` +`https://www.youtube.com` for the IFrame API script, `frame-src` for the player, `img-src` +`https://i.ytimg.com`
for thumbnails.) A policy cannot change after load: if you add a YouTube lane to a page that is already open, a notice asks
you to reload that page and the OBS overlay. Whether the API script also needs other hosts was **not** checked against live
YouTube (see TEST-RESULTS.md); if the player never starts, the browser console names the blocked host.

## Song requests and the Now Playing card

Add a lane of type **Song requests** (Lanes, suggested command `!sr`; `!q` keeps working next to it). Viewers type
**`!sr artist - title`** (any free text). Rules, per lane and all editable in the lane's settings:

- **Active requests per viewer** (default 1): a viewer with a request still waiting cannot add another until it is done or removed.
- **Cooldown** between one viewer's requests (default 30 seconds, 0 = none). It counts from their last request even after
  that song was played.
- Max songs in the queue, open/closed, overlay visibility, like every lane. Your own *Add by hand* skips the viewer limits.
- If the text is a **YouTube video code or link** it goes to your **YouTube lane** when you have one (so it gets that lane's
  mandatory approval and player). With no YouTube lane it stays a song request and shows the thumbnail. A bare 11-letter word
  such as a song called "Radioactive" is not mistaken for a video code (a bare code needs a digit, `-`, `_` or a capital
  letter inside it; a pasted link always counts).
- Nothing plays by itself: a song request is a line in your list until **you** play the song and press **Done**.
  There is no API key and no title lookup anywhere.

The command can also be set by URL, like `cmd`: `?sr=!request&srmax=2&srcool=15` (creates the songs lane if the page has none).
The OBS URLs ChatQ shows already include these.

**Now Playing card:** *Show it on stream (OBS)* has a **Now Playing card URL** (`?view=nowplaying&lane=<id>&bg=transparent`).
Add it as its own Browser Source (about 520 x 420). It shows the current song (requester, title and artist, or the YouTube
thumbnail), and the **next 3**, and moves on when you press Done in your OBS dock (same browser, same saved queue). Options:
`&pop=1` hides the card until a viewer types your **Now Playing command**, `&idle=hide` hides it when the queue is empty, and the
four `--np-*` colors at the top of the `.nowplaying` CSS are the easy way to recolor it. The optional **Now Playing command**
(Settings, for example `!song`, or `&song=!song&songsecs=8` in the URL) pops the card for a few seconds. It is display only:
it never changes the queue and never posts in chat. A request held for your approval is never shown on stream.

**Copyright:** playing other people's music or videos on a live stream can break copyright rules, and the risk falls on you,
the streamer, not on ChatQ or the viewer who asked. Some YouTube videos also cannot be embedded. Only play what you have the
right to play.

## Music provider lanes (Spotify, SoundCloud, Jamendo)

Three more lane types (add them under *Lanes*): **Spotify** (`!spotify`), **SoundCloud** (`!sc`) and **Jamendo** (`!jam`). Commands are
configurable, and `!sr` is smart: it sends a request to the matching provider lane when the text is a Spotify track id or link, a
soundcloud.com link, `soundcloud artist/track`, or `jamendo <words>` (and a YouTube id or link to the YouTube lane), but only if you have such a
lane. A bare `artist/track` is not guessed in `!sr` (a band like AC/DC is a band), but `!sc artist/track` works. URL parameters
`?spotify=!spotify&sc=!sc&jam=!jam` create the lanes (the OBS URLs ChatQ shows already include them).

**Every provider request waits for your Approve.** This is enforced where the player is drawn, not only when a request arrives: an unapproved
request is never embedded, never played and never listed on the stream overlay. The embed/player shows the first approved request of the lane
in the OBS overlay (`player=1`, or the lane's *Play in the OBS overlay*) or on the page (*Play in this browser*). Spotify and SoundCloud do not
tell ChatQ when a song ends, so press **Done** to move on; Jamendo audio advances by itself. No provider needs an API key from you except Jamendo.

- **Spotify:** viewers send a 22-character track id or an `open.spotify.com/track/<id>` link (validated strictly, tracking parameters dropped).
  ChatQ shows Spotify's official embed (`open.spotify.com/embed/track/<id>`). **Full songs play only if you are logged into Spotify with Premium
  in that same browser or OBS source; otherwise Spotify plays 30-second previews.** No key, no title lookup.
- **SoundCloud:** a soundcloud.com track link, or the short form `artist/track` (chat link filters often block links). Only two-part track
  addresses are accepted (not playlists, profiles or site pages). Shown in SoundCloud's own widget (`w.soundcloud.com/player`). Some tracks block embedding.
- **Jamendo ("stream-safe" lane):** you paste **your own** free Jamendo `client_id` (from devportal.jamendo.com) in *Settings*. It is stored in this
  browser only: never in a URL, never exported, never in the code. `!jam <search words>` asks the Jamendo API for the top result, queues it (held)
  and, once approved, plays Jamendo's audio stream. **License:** Jamendo's free streaming is for personal use; playing it to an audience needs a Jamendo
  Licensing plan that covers streaming ([terms](https://licensing.jamendo.com/en/legal/termsofuse)). Check the track's license. Because the key is
  in the browser that listens to chat, enter it in the OBS dock/page of the same browser as the overlay that hears chat.
- **CSP:** each lane type adds only its own hosts, and only when such a lane exists: Spotify `frame-src https://open.spotify.com`; SoundCloud
  `frame-src https://w.soundcloud.com`; Jamendo `connect-src https://api.jamendo.com` and `media-src https://prod-1.storage.jamendo.com` (the audio host
  Jamendo documents; if Jamendo serves audio from another host the track errors and is skipped). A page open before you add a lane asks you to reload.
- **Copyright:** Spotify and SoundCloud tracks are other people's recordings. Playing them on a live stream can break copyright rules, and the
  risk falls on you, the streamer. Only play what you have the right to play.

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
  learn.html    the plain-English guide for people who want to build their own (no JavaScript, own strict CSP)
  src/          core.js (queue, lanes, song requests, YouTube ids), replies.js (reply logic), youtube.js (play-queue state machine),
                kick-relay-client.js (sign-in), app.js (UI)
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
  the first live run must check them.
- One Kick app has one webhook URL and an unverified app can hold 1,000
  `chat.message.sent` subscriptions.
- Cloudflare free plan: 100,000 Worker requests a day; every chat message in a
  subscribed channel is one webhook request. Durable Object free-plan limits were
  not verified here: check the Cloudflare dashboard.
- Results of every test, and what was not tested: [TEST-RESULTS.md](TEST-RESULTS.md).

License: MIT ([LICENSE](LICENSE)).
