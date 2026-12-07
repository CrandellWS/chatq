# Run your own ChatQ relay (self-host)

> **UNVERIFIED note.** These steps follow Kick's and Cloudflare's documentation
> as of November 2026. They have not yet been done end to end against live Kick.
> Menu names may have moved. Kick details that still need a live check are
> still to be checked against live Kick (see the relay notes in SECURITY.md).

## What you are building, and why

ChatQ works without any of this: it reads your public chat. The relay is only
needed for **Sign in with Kick** (real badges, replies in chat). If you use
someone else's relay, that person's server sees your Kick sign-in on its way
through. If you run **your own**, nobody else is in the path: your own Kick app
and your own free Cloudflare Worker.

Time: about 30 to 45 minutes the first time. Cost: $0 on the free plans.

## 1. Before you start

- A Kick account with **two-factor authentication** turned on (Kick requires it
  for developer apps).
- A computer with a terminal (Windows: PowerShell; Mac: Terminal).
- The address where your ChatQ page will live, for example
  `https://chatq.example.invalid/index.html`. It must be https (a free static
  host such as Cloudflare Pages works). Write it down; below it is called
  **YOUR PAGE**. Its first part (`https://chatq.example.invalid`) is **YOUR SITE**.

## 2. Choose the Kick developer app (read this first)

**Kick allows only TWO developer apps per account.** You may not be able to make
a new one. And **each app has exactly one webhook URL**: whatever that URL points
at receives the chat events for every channel the app subscribes to.

1. Open Kick, *Settings*, then the *Developer* section (approximate location; it
   may have moved).
2. If you have a free slot, create a new app just for ChatQ. That is the safest choice.
3. If you must reuse an app:
   - **Never touch an app that serves another bot or service you run.**
   - First check whether anything currently uses this app's **webhook URL** or
     **redirect URLs** (a running bot, a script, another tool). If anything
     depends on the webhook, do not use this app: changing the webhook URL would
     break it.
   - **Write down the current values** (webhook URL, every redirect URL, scopes,
     name) before changing anything, so you can put them back exactly.
   - **Add** your redirect URL next to the existing ones if the settings allow
     several, rather than replacing one.

## 3. Fill in the app

| Kick field | What to enter | Example |
|---|---|---|
| App name | anything you like | `ChatQ for mychannel` |
| Redirect URL | **YOUR PAGE**, exactly | `https://chatq.example.invalid/index.html` |
| Webhook URL | your relay address + `/webhook` (you get the address in step 6; come back then) | `https://chatq-relay.yourname.workers.dev/webhook` |
| Scopes | `user:read`, `channel:read`, `events:subscribe`, and `chat:write` only if you want replies | |

Exact match matters: `https://...index.html` and `https://.../index.html/` are
different addresses to Kick. No trailing slash unless your page really has one.

Keep the page open: you need the **Client ID** and the **Client Secret**. The
secret is a password. Never paste it in chat, Discord, a screenshot or a file.

## 4. Free Cloudflare account

Sign up at dash.cloudflare.com (free plan). Confirm your email.

## 5. Install Node and the relay

1. Install Node.js 22 (LTS) from nodejs.org.
2. Download this repository and open a terminal in its `relay` folder.
3. Run `npm ci` (installs the pinned tools; takes a minute).

## 6. Configure and deploy

1. Copy `wrangler.toml` to `wrangler.local.toml` (this copy is ignored by git).
2. In `wrangler.local.toml` set:
   - `KICK_CLIENT_ID` = your Client ID
   - `REDIRECT_URI` = **YOUR PAGE**
   - `ALLOWED_ORIGINS` = **YOUR SITE** (no path, no trailing slash)
   - `SEND_ENABLED = "1"` only if you want replies (otherwise leave `"0"`)
   - leave `SUBSCRIBE_MODE = "proxy"` (ChatQ needs it)
3. Log in to Cloudflare: `npx wrangler login` (opens your browser; approve).
4. Deploy: `npx wrangler deploy --config wrangler.local.toml`.
   Success looks like `Deployed chatq-relay ... https://chatq-relay.<you>.workers.dev`.
   That address is **YOUR RELAY**.
5. Go back to the Kick app and set the **Webhook URL** to `YOUR RELAY/webhook`.

Common errors: "not logged in" (run step 3 again); "Durable Objects ...
new_sqlite_classes" (keep the `[[migrations]]` block exactly as it is).

## 7. Set the secret

`npx wrangler secret put KICK_CLIENT_SECRET --config wrangler.local.toml`

It asks for the value: paste the Client Secret and press Enter. Nothing is
shown. It is stored encrypted at Cloudflare, not in any file.

## 8. Point ChatQ at your relay

Open **YOUR PAGE**, open *Kick sign-in (optional)*, set **Relay URL** to
**YOUR RELAY**, reload the page, then click **Sign in with Kick**.

## 9. Check it works

1. After approving on kick.com you are back on ChatQ and it says *Signed in as ...*.
2. The status chips show *Chat: Kick webhooks* in green.
3. Type `!q test` in your own Kick chat: it appears in the queue.
4. Replies (optional): *Allow replies*, approve again, tick *Reply in chat*.
   The red **REPLIES ON** banner appears. Type `!pos` in your chat: ChatQ answers.

Troubleshooting:
- *Sign-in did not finish*: the redirect URL at Kick must match YOUR PAGE exactly.
- *origin_not_allowed*: `ALLOWED_ORIGINS` must be YOUR SITE exactly.
- Nothing arrives: the webhook URL at Kick must be `YOUR RELAY/webhook`.
- *relay operator has sending turned off*: set `SEND_ENABLED = "1"` and deploy again.

## 10. Rotate the secret

Regenerate the secret in the Kick app, run step 7 again with the new value. Sign
in again in ChatQ if it asks.

## 11. Shut it down

1. In ChatQ: *Sign out* (this also removes the chat subscription).
2. Delete the Worker in the Cloudflare dashboard (*Workers & Pages*).
3. Restore the Kick app's old webhook and redirect values if you reused an app,
   or delete the app if it was made for ChatQ.
4. Kick account settings, connected apps: revoke ChatQ.

## 12. Cost

Cloudflare's free plan allows 100,000 Worker requests a day. Every chat message
in a channel that is being read costs one request, plus a few per sign-in and
reconnect. If the daily limit is reached, the relay answers with errors until
the next day; ChatQ shows a disconnected or busy status, and Kick may stop
sending after more than a day of failures. Durable Object free-plan limits were
not verified: check the Cloudflare dashboard. $0 unless you choose a paid plan.
