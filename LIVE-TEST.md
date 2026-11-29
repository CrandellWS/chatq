# First live run: checklist (for Bill)

Everything below was only tested against the local mock. This is the exact
order for the first run against real Kick. Tick each box and write what you saw.
Stop at the first failure: a wrong guess is a one-file fix in `relay/src/kick.js`
(relay) or `app/src/kick-relay-client.js` (page).

Nothing here touches your existing bots, the duet bridge, or the current ChatQ
test page.

## (a) The Kick developer app

Kick allows **only two developer apps per account**, so a brand-new app may not
be possible. You may use your personal Kick app intended for this kind of use.

- [ ] **Never use or edit the app that serves your existing bots.**
- [ ] For the app you pick, FIRST check whether its **webhook URL** or any
      **redirect URL** is used by anything running right now (bots, scripts,
      tunnels, other tools). An app has a **single webhook URL**: only point it at
      this relay if nothing else depends on that webhook.
- [ ] **Write down the current values before changing anything** (webhook URL,
      every redirect URL, scopes, name), here:

      webhook URL: ________________________________
      redirect URLs: ______________________________
      scopes: _____________________________________

- [ ] Redirect URL: the exact address of the ChatQ page you test with, e.g.
      `https://<your test page host>/index.html`. If the settings allow several
      redirect URLs, **add** this one; do not replace an existing one.
- [ ] Webhook URL: `<relay address>/webhook` (from step b).
- [ ] Scopes: `user:read`, `channel:read`, `events:subscribe`, `chat:write`.
- [ ] Afterwards (or if anything goes wrong): put the old values back exactly.

## (b) Running the relay for the test

Option 1, deployed Worker (you run these yourself; the agent never did):

```bash
cd ~/projects/chatq/relay
cp wrangler.toml wrangler.local.toml      # edit: KICK_CLIENT_ID, REDIRECT_URI, ALLOWED_ORIGINS, SEND_ENABLED="1"
npx wrangler login                        # Bill, in the browser
npx wrangler secret put KICK_CLIENT_SECRET --config wrangler.local.toml
npx wrangler deploy --config wrangler.local.toml
```

Option 2, local `wrangler dev` behind a Cloudflare quick tunnel (no deploy):

```bash
cd ~/projects/chatq/relay
printf 'KICK_CLIENT_SECRET=<paste>\n' > .dev.vars   # git-ignored; delete it after the test
npx wrangler dev --config wrangler.local.toml --ip 127.0.0.1 --port 8811
# second terminal. On this machine cloudflared needs an EMPTY config file or quick tunnels 404:
touch /tmp/empty-cloudflared.yml
cloudflared tunnel --config /tmp/empty-cloudflared.yml --url http://127.0.0.1:8811
```

The tunnel prints `https://<random>.trycloudflare.com`: that is the relay
address (webhook URL = it + `/webhook`; ChatQ's *Relay URL* = it). It changes
every time the tunnel restarts, so the Kick webhook URL must be updated each run.
Ports 8787 and 8797 are in use on this machine; do not use them.

The ChatQ page must be served over https from the origin in `ALLOWED_ORIGINS`
(it can be a second quick tunnel in front of a static server for `app/`).

## (c) The three things to re-verify against live Kick

### 1. identify(): who the token belongs to, and its real scopes
- [ ] `GET /public/v1/users` with no query returns the **token owner** (your
      user_id), not some other user. Watch: ChatQ says *Signed in as <you>*.
- [ ] `POST /oauth/token/introspect` returns the real granted scopes and `exp`.
      Check: before *Allow replies*, the *Reply in chat* switch stays disabled
      ("does not allow sending yet"); after it, it becomes available.
- [ ] If introspect does not work, sending is refused (fail closed) and the
      bound-socket expiry falls back to 1 hour. Note what you saw.

### 2. A real signed webhook
- [ ] Header names: `Kick-Event-Message-Id`, `Kick-Event-Message-Timestamp`,
      `Kick-Event-Signature` (plus `Kick-Event-Type`, `Kick-Event-Version`).
- [ ] Timestamp format (RFC 3339 or epoch) is accepted: a `!q test` in your chat
      shows up in ChatQ. If not, `wrangler tail` shows 400s on `/webhook`.
- [ ] Signed string `id.timestamp.rawbody` and RSA SHA-256 verify: no 401s.
- [ ] Public key envelope from `GET /public/v1/public-key` is parsed.
- [ ] Real badge payload shape: in ChatQ *Settings, Chat feed diagnostics*, a
      message from a subscriber/mod shows `subscriber`/`moderator`; your own
      message shows `broadcaster`.

### 3. Token flows and logs
- [ ] Exchange works (sign-in finishes); refresh works (stay connected past the
      first `expires_in`; the relay closes the socket at expiry with
      `token_expired` and ChatQ reconnects by itself).
- [ ] Refresh rotation: after a refresh the old refresh token no longer works.
- [ ] Revoke: *Sign out* then check Kick's connected-apps page.
- [ ] Redirect exact match: a trailing slash difference is refused by Kick.
- [ ] `npx wrangler tail` (deployed) or the `wrangler dev` terminal during a full
      sign-in, a message and a reply shows **no token, code, verifier or secret**
      anywhere (the code has no console output at all; tail shows only request lines).
- [ ] CORS of id.kick.com / api.kick.com from a browser: not needed by ChatQ
      (proxy mode). Optional: note what the browser console says if tried.
- [ ] Subscription cleanup: after *Disconnect*, `GET /public/v1/events/subscriptions`
      (or Kick's dashboard) shows no ChatQ subscription. Note whether the DELETE
      call shape (`?id=`) worked.

## (d) Turning replies on, and the first safe test message

1. Signed in, connected, chat arriving (step c2 done).
2. Click **Allow replies**, approve `chat:write` on kick.com.
3. Leave the queue **CLOSED** first and the "closed" reply unticked: nothing
   should be posted. Then open the queue.
4. Tick **Reply in chat**. The red **REPLIES ON** banner must appear.
5. Safe first message, typed by YOU in your own chat: `!pos`
   Expected reply: `@<you> you're not in the queue`.
6. Then `!q test`: expected `@<you> you're #1 in the queue`. Exactly one reply,
   and ChatQ must not answer its own reply.
7. Check Kick kept the invisible end marker or not (both are fine; ChatQ also
   recognises its own messages by id and text). Note it: ______
8. Turn replies off with the banner button. Confirm nothing more is posted.
9. Restore the Kick app values from step (a) if you changed a shared app.
