'use strict';
(function () {

  /* =====================================================================
   * CONFIG
   * ===================================================================== */

  // >>> KICK CHAT KEY <<<
  // Kick's public Pusher app key (a public identifier used by Kick's own web client, not a secret).
  // It is deliberately EMPTY in the published file. Set it in Settings or add ?key=... to the URL
  // (see README, "Kick chat key (when it rotates)").
  const KICK_CHAT_APP_KEY = '';

  const PUSHER_URL = 'wss://ws-us2.pusher.com/app/'; // must match connect-src in the CSP above
  const PUSHER_QUERY = '?protocol=7&client=js&version=8.4.0-rc2&flash=false';
  const LOOKUP_TIMEOUT_MS = 15000;
  const NO_MSG_WARN_MS = 90000;     // subscribed but silent this long -> warn
  const README_KEY_URL = 'https://github.com/CrandellWS/chatq#kick-chat-key-when-it-rotates';
  const APP_VERSION = '3.3.0';
  const YT_SETTLE_MS = 2500;        // an admin page waits this long for an overlay player to announce itself before it may play
  const YT_API_TIMEOUT_MS = 20000;  // the YouTube IFrame API script must load within this
  const KEY_FETCH_TIMEOUT_MS = 10000; // optional key worker request
  const MOD_RATE_MS = 1000;         // each mod command at most once per second (per listening page)
  const CLEAR_ARM_MS = 10000;       // "!clear" must come twice within this window

  const Core = window.ChatQueueCore;
  const YTM = window.ChatQYouTube;
  const SCHEMA = Core.CONST.SCHEMA;
  const DRAW_MAX_WINNERS = Core.CONST.DRAW_MAX_WINNERS;
  const DRAW_USERS_KEEP = Core.CONST.DRAW_USERS_KEEP;


  /* =====================================================================
   * STORAGE: namespaced localStorage with an in-memory fallback
   * ===================================================================== */
  const Store = (function () {
    const PREFIX = 'chatqueue_';
    const mem = {};
    let ok = true;
    try { const k = PREFIX + '_probe'; window.localStorage.setItem(k, '1'); window.localStorage.removeItem(k); } catch (e) { ok = false; }
    function getRaw(name) {
      const key = PREFIX + name;
      if (ok) {
        try { const s = window.localStorage.getItem(key); if (s !== null) mem[key] = s; else delete mem[key]; } catch (e) { ok = false; }
      }
      return mem[key] === undefined ? null : mem[key];
    }
    function get(name) {
      const s = getRaw(name);
      if (s === null) return null;
      try { return JSON.parse(s); } catch (e) { return null; }
    }
    // Like get(), but stored text that is not JSON comes back as Core.UNREADABLE (so migration can tell
    // "missing" from "corrupt" and back the corrupt text up before replacing it).
    function read(name) {
      const s = getRaw(name);
      if (s === null) return null;
      try { return JSON.parse(s); } catch (e) { return Core.UNREADABLE; }
    }
    function set(name, value) {
      const key = PREFIX + name;
      const s = JSON.stringify(value);
      if (mem[key] === s) return; // unchanged: skip the write (and the storage event it would cause in other tabs)
      mem[key] = s;
      if (ok) { try { window.localStorage.setItem(key, s); } catch (e) { ok = false; } }
    }
    return { get: get, getRaw: getRaw, read: read, set: set, PREFIX: PREFIX, get available() { return ok; } };
  })();

  /* =====================================================================
   * KICK CHAT SOURCE (read-only). Emits normalized events:
   *   {type:'message', platform:'kick', user, text, id, ts, badges}   (badges: bounded, UNVERIFIED)
   *   {type:'status', step:'lookup'|'socket'|'sub', state:'idle'|'pending'|'ok'|'error', detail}
   *   {type:'count', n}   {type:'notice', code, text}   {type:'room', id}   {type:'diag', shape, badges}
   * Other platforms can implement the same connect()/disconnect()/onEvent shape later.
   * The ONLY frames ever sent are one pusher:subscribe per socket and pusher:pong replies.
   * The ONLY HTTP requests are the lookup GETs and, if the user configured one, one GET per connect
   * attempt to their own key worker (keyUrl).
   * ===================================================================== */
  function createKickSource(onEvent) {
    let run = 0, ws = null, room = null, attempt = 0, wanted = false, fatal = false;
    let retryTimer = null, watchdogTimer = null, silentTimer = null, watchdogMs = 150000, msgCount = 0;
    let target = null;
    // key worker state, reset on every connect attempt: asked at most once per attempt
    let sessionKey = '', keyAsked = false, keyFail = '', usedKey = '', fetchedVia = '';

    function emit(ev) { try { onEvent(ev); } catch (e) { console.error(e); } }
    function status(step, state, detail) { emit({ type: 'status', step: step, state: state, detail: detail || '' }); }
    function clearTimers() {
      clearTimeout(retryTimer); clearTimeout(watchdogTimer); clearTimeout(silentTimer);
      retryTimer = watchdogTimer = silentTimer = null;
    }
    function dropSocket() {
      if (!ws) return;
      const s = ws; ws = null;
      s.onopen = s.onmessage = s.onclose = s.onerror = null; // so the old close can't overwrite new status
      try { s.close(); } catch (e) { /* ignore */ }
    }

    function fetchJson(url) {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(function () { ctl.abort(); }, LOOKUP_TIMEOUT_MS) : null;
      return fetch(url, { credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined })
        .then(function (r) {
          if (!r.ok) { const err = new Error('HTTP ' + r.status); err.httpStatus = r.status; throw err; }
          return r.json();
        })
        .finally(function () { if (timer) clearTimeout(timer); });
    }

    // Optional: ask the user's own key worker (see key-worker/README.md) for the current Pusher key.
    // GET <keyUrl>?channel=<slug>  ->  {ok:true, key, cluster, fetchedAt} | {ok:false, error}
    function fetchKey(keyUrl, slug) {
      if (!slug) return Promise.reject(new Error('the key worker needs the channel name, and only a chatroom ID is set'));
      const origin = Core.keyUrlOrigin(keyUrl);
      const allowed = Array.isArray(window.__chatqKeyOrigins) ? window.__chatqKeyOrigins : [];
      if (!origin || allowed.indexOf(origin) === -1) {
        return Promise.reject(new Error('this page was loaded before the key worker URL was set, so its security policy blocks ' + (origin || 'it') + '. Reload the page'));
      }
      const u = new URL(keyUrl);
      u.searchParams.set('channel', slug);
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(function () { ctl.abort(); }, KEY_FETCH_TIMEOUT_MS) : null;
      return fetch(u.href, { method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined })
        .then(function (r) {
          return r.json().then(function (j) { return { r: r, j: j }; }, function () { return { r: r, j: null }; });
        }, function (e) {
          throw new Error(e && e.name === 'AbortError' ? 'no answer within ' + Math.round(KEY_FETCH_TIMEOUT_MS / 1000) + 's' : 'could not reach it (network, CORS or security policy)');
        })
        .then(function (x) {
          const j = x.j;
          if (!j || typeof j !== 'object') throw new Error('HTTP ' + x.r.status + ', not a ChatQ key worker reply');
          if (j.ok !== true) throw new Error('it answered: ' + Core.cleanText(typeof j.error === 'string' ? j.error : 'HTTP ' + x.r.status, 80));
          const key = Core.normalizeKey(j.key);
          if (!key) throw new Error('its reply had no usable key');
          const cluster = typeof j.cluster === 'string' ? Core.cleanText(j.cluster, 20) : '';
          if (cluster && cluster !== 'us2') throw new Error('the key is for Pusher cluster "' + cluster + '"; ChatQ only supports us2 (code update needed)');
          return { key: key, fetchedAt: Number.isFinite(j.fetchedAt) ? j.fetchedAt : Date.now() };
        })
        .finally(function () { if (timer) clearTimeout(timer); });
    }

    // Asks the key worker once for this connect attempt, then (re)opens the socket with its key.
    function askWorker(mine, why) {
      keyAsked = true;
      status('socket', 'pending', 'asking your key worker');
      fetchKey(target.keyUrl, target.channel).then(function (res) {
        if (mine !== run) return;
        if (why === '4001' && res.key === usedKey) throw new Error('it returned the same key Kick just rejected');
        sessionKey = res.key; fetchedVia = why;
        const at = new Date(res.fetchedAt);
        const when = isNaN(at.getTime()) ? '' : ' (fetched ' + at.toLocaleTimeString() + ')';
        emit({ type: 'notice', code: 'key', level: 'info', text: why === '4001'
          ? 'Kick rejected the saved chat key (4001), so ChatQ is using the key from your key worker' + when + ' for this session. Update the saved key in Settings when you can.'
          : 'Using the chat key from your key worker' + when + ' for this session.' });
        fatal = false; attempt = 0;
        openSocket(mine);
      }).catch(function (e) {
        if (mine !== run) return;
        keyFail = 'Your key worker failed: ' + (e && e.message ? e.message : 'unknown error') + '.';
        wanted = false;
        if (why === '4001') { status('socket', 'error', 'key rejected (4001)'); keyRejected(); }
        else openSocket(mine); // falls through to the "no key" message, with the reason
      });
    }

    // slug -> chatroom id (v2 then v1; also tries "_" -> "-" since Kick slugs use dashes)
    async function lookup(slug) {
      const errors = [];
      const slugs = [slug];
      if (slug.indexOf('_') !== -1) slugs.push(slug.replace(/_/g, '-'));
      let notFound = 0, tries = 0;
      for (const sl of slugs) {
        for (const v of ['v2', 'v1']) {
          tries++;
          try {
            const j = await fetchJson('https://kick.com/api/' + v + '/channels/' + encodeURIComponent(sl));
            const id = j && j.chatroom && j.chatroom.id;
            if (id) return { id: String(id), v: v, slug: sl };
            errors.push(v + ': no chatroom ID in reply');
          } catch (e) {
            if (e.httpStatus === 404) notFound++;
            errors.push(v + ': ' + (e.httpStatus ? 'HTTP ' + e.httpStatus : (e.name + ' ' + e.message)));
          }
        }
      }
      const err = new Error(errors.join('; '));
      err.notFound = notFound === tries;
      err.blocked = errors.some(function (x) { return /TypeError|Failed to fetch|NetworkError|AbortError|HTTP (403|429|5\d\d)/.test(x); });
      throw err;
    }

    function connect(opts) {
      // opts: { channel, roomId, key, keyUrl }. key = manual/configured key (always wins); keyUrl = optional worker.
      const mine = ++run;
      clearTimers(); dropSocket();
      wanted = true; fatal = false; attempt = 0; msgCount = 0; room = null; target = opts;
      sessionKey = ''; keyAsked = false; keyFail = ''; usedKey = ''; fetchedVia = '';
      emit({ type: 'count', n: 0 });
      status('sub', 'idle'); status('socket', 'idle');
      if (opts.roomId) {
        status('lookup', 'ok', 'manual chatroom ' + opts.roomId);
        room = opts.roomId; emit({ type: 'room', id: room }); openSocket(mine);
        return;
      }
      status('lookup', 'pending', 'looking up ' + opts.channel);
      lookup(opts.channel).then(function (res) {
        if (mine !== run) return; // stale: user clicked Connect again or switched channel
        status('lookup', 'ok', 'chatroom ' + res.id + ' (' + res.v + ')');
        room = res.id; emit({ type: 'room', id: room });
        openSocket(mine);
      }, function (e) {
        if (mine !== run) return;
        wanted = false;
        let text;
        if (e.notFound) text = 'Kick channel "' + opts.channel + '" was not found. Check the spelling.';
        else if (e.blocked) text = 'Could not reach Kick to look up "' + opts.channel + '" (blocked by the browser, the network, or Cloudflare). Try again in a minute, or type the chatroom ID by hand in Settings.';
        else text = 'Kick lookup failed for "' + opts.channel + '". Try again, or type the chatroom ID by hand in Settings.';
        status('lookup', 'error', e.message);
        emit({ type: 'notice', code: 'conn', level: 'bad', text: text, detail: e.message });
      });
    }

    function openSocket(mine) {
      // The manual/configured key wins; a key from the worker is used only for this session.
      const key = sessionKey || target.key;
      if (!key) {
        if (target.keyUrl && !keyAsked) { askWorker(mine, 'nokey'); return; }
        wanted = false;
        status('socket', 'error', 'no chat key');
        emit({ type: 'notice', code: 'conn', level: 'bad', text: 'No Kick chat key is set, so ChatQ cannot read chat. ' + (keyFail ? keyFail + ' ' : '') + 'Paste the key in Settings; see the README section "Kick chat key".', link: README_KEY_URL });
        return;
      }
      usedKey = key;
      let sock;
      try { sock = new WebSocket(PUSHER_URL + encodeURIComponent(key) + PUSHER_QUERY); }
      catch (e) { status('socket', 'error', e.message); scheduleRetry(mine); return; }
      ws = sock;
      let subscribeSent = false;
      status('socket', 'pending', 'connecting');
      sock.onopen = function () {
        if (mine !== run || ws !== sock) return;
        status('socket', 'ok', 'open');
        bumpWatchdog(mine, sock);
        if (!subscribeSent) { // exactly one subscribe per socket
          subscribeSent = true;
          sock.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: 'chatrooms.' + room + '.v2' } }));
          status('sub', 'pending', 'subscribing');
        }
      };
      sock.onmessage = function (m) {
        if (mine !== run || ws !== sock) return;
        bumpWatchdog(mine, sock);
        handleFrame(sock, m.data);
      };
      sock.onerror = function () { /* a close event always follows */ };
      sock.onclose = function (e) {
        if (mine !== run || ws !== sock) return;
        ws = null;
        clearTimeout(watchdogTimer); clearTimeout(silentTimer);
        status('sub', 'idle');
        const code = e && e.code;
        // Pusher: 4000-4099 = don't reconnect unchanged (4001 = app key rejected).
        if (fatal || (code >= 4000 && code <= 4099)) {
          wanted = false;
          status('socket', 'error', 'closed (code ' + code + ')');
          if (code === 4001 || fatal === 4001) {
            if (canAskWorker()) { wanted = true; askWorker(mine, '4001'); return; } // once per connect attempt
            keyRejected();
          }
          else emit({ type: 'notice', code: 'conn', level: 'bad', text: 'Kick chat refused the connection (code ' + code + '). Reconnect by pressing Connect.' });
          return;
        }
        if (!wanted) { status('socket', 'idle', 'closed'); return; }
        scheduleRetry(mine, code >= 4200 && code <= 4299 ? 500 : null, code);
      };
    }

    function canAskWorker() { return !!(target && target.keyUrl && !keyAsked); }
    function keyRejected() {
      const extra = keyFail ? ' ' + keyFail : fetchedVia ? ' The key from your key worker was rejected too.' : '';
      emit({ type: 'notice', code: 'conn', level: 'bad', text: 'Kick changed its chat key; the tool needs an update (Pusher error 4001).' + extra, link: README_KEY_URL });
    }

    function scheduleRetry(mine, fixedDelay, code) {
      const delay = fixedDelay != null ? fixedDelay : Core.backoffDelay(attempt);
      attempt++;
      status('socket', 'pending', 'dropped' + (code ? ' (code ' + code + ')' : '') + ', reconnecting in ' + Math.round(delay / 1000) + 's');
      clearTimeout(retryTimer);
      retryTimer = setTimeout(function () { if (mine === run && wanted) openSocket(mine); }, delay);
    }

    // If the socket goes silent (no frames, not even pings) it is dead: replace it.
    function bumpWatchdog(mine, sock) {
      clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(function () {
        if (mine !== run || ws !== sock) return;
        dropSocket(); status('sub', 'idle');
        scheduleRetry(mine, null, 'timeout');
      }, watchdogMs);
    }

    function parseMaybe(x) { if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch (e) { return x; } }

    function handleFrame(sock, raw) {
      let f;
      try { f = JSON.parse(raw); } catch (e) { return; }
      if (!f || typeof f !== 'object') return;
      const ev = f.event;
      if (ev === 'pusher:ping') { sock.send(JSON.stringify({ event: 'pusher:pong', data: {} })); return; }
      if (ev === 'pusher:connection_established') {
        const d = parseMaybe(f.data);
        const t = d && Number(d.activity_timeout);
        if (t > 0) watchdogMs = (t + 30) * 1000;
        return;
      }
      if (ev === 'pusher_internal:subscription_succeeded') {
        if (f.channel !== 'chatrooms.' + room + '.v2') return;
        attempt = 0;
        status('sub', 'ok', f.channel);
        emit({ type: 'subscribed' });
        clearTimeout(silentTimer);
        silentTimer = setTimeout(function () {
          if (msgCount === 0 && ws === sock) emit({ type: 'notice', code: 'nomsgs', level: 'warn', text: 'Connected, but no chat messages seen yet. If chat is active, the chatroom ID or chat key may be wrong ("subscribed" alone is not proof).' });
        }, NO_MSG_WARN_MS);
        return;
      }
      if (ev === 'pusher:error' || ev === 'pusher:subscription_error') {
        const d = parseMaybe(f.data);
        const code = d && typeof d === 'object' ? (d.code || (d.error && d.error.code)) : null;
        if (code === 4001) { fatal = 4001; if (!canAskWorker()) keyRejected(); } // with a key worker: decided on close
        else emit({ type: 'notice', code: 'conn', level: 'bad', text: 'Kick chat error: ' + (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 300) });
        if (ev === 'pusher:subscription_error') status('sub', 'error', 'subscription error');
        return;
      }
      if (ev !== 'App\\Events\\ChatMessageEvent') return;
      if (f.channel && f.channel !== 'chatrooms.' + room + '.v2') return;
      const d = parseMaybe(f.data);
      if (!d || typeof d !== 'object') return;
      msgCount++;
      emit({ type: 'count', n: msgCount });
      const user = d.sender && (d.sender.username || d.sender.slug);
      const ts = Date.parse(d.created_at);
      const badges = Core.extractBadges(d); // assumed shapes, see Core.badgeTypes; unverified
      emit({ type: 'diag', shape: Core.describeShape(d.sender, 4), badges: badges });
      emit({
        type: 'message', platform: 'kick', user: String(user || '(unknown)'), text: String(d.content == null ? '' : d.content),
        id: d.id != null ? String(d.id) : (d.created_at && user ? user + '|' + d.created_at + '|' + String(d.content || '').slice(0, 50) : null),
        ts: Number.isFinite(ts) ? ts : Date.now(), badges: badges
      });
    }

    function disconnect() {
      ++run; wanted = false; clearTimers(); dropSocket();
      status('lookup', 'idle'); status('socket', 'idle'); status('sub', 'idle');
    }

    return { connect: connect, disconnect: disconnect, get target() { return wanted ? target : null; } };
  }

  /* =====================================================================
   * KICK SIGN-IN SOURCE (v3, optional). Same shape as createKickSource:
   * connect(opts) / disconnect() / target, and the same events. Chat comes from
   * the relay WebSocket (Kick's signed chat.message.sent webhooks), so the badges
   * are Kick's own. Uses window.KickRelay (inlined above). Also exposes sign-in,
   * sign-out and send for the reply engine.
   * ===================================================================== */
  function isLoopbackHost(h) { return h === '127.0.0.1' || h === 'localhost' || h === '[::1]'; }
  function relayBadgeTypes(b) {
    const out = [];
    if (!b || typeof b !== 'object') return out;
    if (b.broadcaster === true) out.push('broadcaster');
    if (b.moderator === true) out.push('moderator');
    if (b.subscriber === true) out.push('subscriber');
    return out;
  }
  function createRelaySource(onEvent) {
    let client = null, clientUrl = '', target = null, run = 0, msgCount = 0;
    function emit(ev) { try { onEvent(ev); } catch (e) { console.error(e); } }
    function status(step, state, detail) { emit({ type: 'status', step: step, state: state, detail: detail || '' }); }
    function getClient(url) {
      const origin = Core.normalizeRelayUrl(url);
      if (!origin || typeof window.KickRelay !== 'object') return null;
      if (client && clientUrl === origin) return client;
      if (client) { const old = client; old.disconnect().catch(function () {}); }
      clientUrl = origin;
      const testing = isLoopbackHost(location.hostname) && isLoopbackHost(new URL(origin).hostname);
      client = window.KickRelay.create({ workerUrl: origin, mode: 'proxy', allowTestHosts: testing });
      client.on('chat', onChat).on('status', onStatus).on('error', onError);
      return client;
    }
    function onChat(n) {
      if (!target) return;
      msgCount++;
      emit({ type: 'count', n: msgCount });
      const badges = relayBadgeTypes(n.badges);
      emit({ type: 'diag', shape: Core.describeShape({ badges: n.badges }, 3) + ' (from Kick sign-in)', badges: badges });
      emit({ type: 'message', platform: 'kick', via: 'relay', user: String(n.user || '(unknown)'), text: String(n.text || ''),
        id: n.id ? String(n.id) : null, ts: Number.isFinite(n.ts) ? n.ts : Date.now(), badges: badges, verifiedBadges: true });
    }
    function onStatus(e) {
      const st = e && e.status;
      if (st === 'connected') { status('socket', 'ok', 'relay connected'); status('sub', 'ok', 'Kick webhooks'); emit({ type: 'subscribed' }); }
      else if (st === 'reconnecting') { status('sub', 'idle'); status('socket', 'pending', 'reconnecting' + (e.detail && e.detail.delayMs ? ' in ' + Math.round(e.detail.delayMs / 1000) + 's' : '')); }
      else if (st === 'subscribed') status('sub', 'pending', 'subscribed, opening socket');
      else if (st === 'signedout') { status('lookup', 'error', 'signed out'); status('socket', 'idle'); status('sub', 'idle'); }
      else if (st === 'error') status('socket', 'error', String(e.detail || 'error'));
      emit({ type: 'relay' });
    }
    function onError(e) {
      if (!e || !e.code) return;
      if (e.code === 'overflow') emit({ type: 'notice', code: 'relayov', level: 'warn', text: e.message });
      else if (e.code === 'rate_limited') emit({ type: 'notice', code: 'relayrl', level: 'warn', text: 'Kick or the relay is rate limiting. ChatQ waits and retries.' });
      else if (e.code !== 'token_expired' && e.code !== 'evicted') emit({ type: 'notice', code: 'relay', level: 'bad', text: 'Kick sign-in: ' + Core.cleanText(e.message || e.code, 200) });
      emit({ type: 'relay' });
    }
    function connect(opts) {
      const mine = ++run;
      target = opts; msgCount = 0;
      emit({ type: 'count', n: 0 });
      status('sub', 'idle'); status('socket', 'idle');
      const c = getClient(opts.relayUrl);
      if (!c) { status('lookup', 'error', 'no relay'); return; }
      const sess = c.session();
      if (!sess) { status('lookup', 'error', 'not signed in'); return; }
      status('lookup', 'ok', 'signed in as ' + Core.cleanText(sess.user.name || sess.user.slug || '?', 40));
      status('socket', 'pending', 'connecting to relay');
      c.connect(sess.user.slug || undefined).then(function () {
        if (mine !== run) return;
        emit({ type: 'relay' });
      }, function (e) {
        if (mine !== run) return;
        status('socket', 'error', e && e.code ? e.code : 'failed');
        emit({ type: 'notice', code: 'conn', level: 'bad', text: 'Kick sign-in: could not connect (' + Core.cleanText(e && (e.message || e.code) || 'error', 160) + ').' });
        emit({ type: 'relay' });
      });
    }
    function disconnect() {
      ++run; target = null;
      if (client) client.disconnect().catch(function () {});
      status('lookup', 'idle'); status('socket', 'idle'); status('sub', 'idle');
    }
    return {
      connect: connect, disconnect: disconnect,
      get target() { return target; },
      client: function (url) { return getClient(url); },
      send: function (text) {
        if (!client || !target) return Promise.reject(Object.assign(new Error('not connected'), { code: 'not_connected' }));
        return client.send(text);
      }
    };
  }

  /* =====================================================================
   * APP: the page. A map of this file (details in learn.html):
   *   Store ........ saves things in the browser (localStorage); nothing leaves your computer
   *   createKickSource ... listens to Kick's public chat feed (read-only) and hands each message to onChat()
   *   onChat ....... one chat message: which lane is it for? ask core.js to apply the rules (Core.addEntry)
   *   applyCmd ..... the buttons: Done, Remove, add a lane, change a setting (also used by the OBS dock)
   *   render* ...... draw the screens: renderAdmin (your control page), renderOverlay (the queue on stream),
   *                  renderNowPlaying (the Now Playing card on stream)
   * The page has "roles", chosen by the URL: normal page, ?admin=false (queue overlay), ?view=nowplaying (song card),
   * ?view=remote (the OBS dock). All of them read the same saved queue, so when one changes it the others redraw.
   * Rule for every render function: text from chat goes in with textContent (via el() or setTextIf()), never innerHTML.
   * ===================================================================== */
  const P = new URLSearchParams(location.search);
  const view = (P.get('view') || '').toLowerCase();
  let role = 'admin';
  if (P.has('selftest')) role = 'selftest';
  else if (view === 'remote') role = 'remote';
  else if (view === 'nowplaying') role = 'nowplaying'; // the Now Playing card for OBS (see renderNowPlaying)
  else if (view === 'overlay' || P.get('admin') === 'false') role = 'overlay';
  // Hosts listen to chat and own the list. The Now Playing page is a host too: it hears chat itself ("!song"), and it
  // reads the same saved queue as the other pages in this browser, so it updates when you press Done in the OBS dock.
  const isHost = role === 'admin' || role === 'overlay' || role === 'nowplaying';
  const hostId = Math.random().toString(36).slice(2, 10);

  const $ = function (id) { return document.getElementById(id); };
  const el = function (tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text; // user text always goes in as text, never HTML
    return e;
  };

  const S = {
    settings: Core.sanitizeSettings(null),
    queues: Core.sanitizeQueues(null, Core.sanitizeSettings(null).lanes),
    playstate: Core.sanitizePlaystate(null),
    peers: {},                  // player announcements from other pages: hostId -> { role, at, lanes }
    draws: Core.sanitizeDraws(null),
    modlog: Core.sanitizeModlog(null),
    status: { lookup: { state: 'idle', detail: '' }, socket: { state: 'idle', detail: '' }, sub: { state: 'idle', detail: '' }, msgs: 0 },
    notices: {},
    lastHostAt: 0,
    diag: null
  };
  const seenLocal = new Set();
  const modRate = {};
  let source = null;          // the active chat source (public feed or Kick sign-in)
  let pusherSource = null;
  let relaySource = null;
  const R = window.ChatQReplies;
  const POS_COMMAND = '!pos';
  // Relay/sign-in state shown in the UI (and sent to the OBS controls dock).
  S.relay = { configured: false, signedIn: false, name: '', slug: '', canSend: false, reason: 'signedout', connected: false };
  S.replyLog = [];
  let bc = null;
  let lastTargetSig = '';
  let drawBusy = false;

  const STORE_KEYS = ['settings', 'entries', 'picked', 'seen', 'queues', 'draws', 'modlog', 'playstate'];
  const BACKUP_KEYS = ['settings', 'entries', 'picked', 'seen', 'queues', 'draws', 'modlog'];
  // Loads everything through Core.migrate. If old (v1) or unreadable data was found, the original text is
  // copied once to chatqueue_backup_v1 and the upgraded v2 data is written back right away.
  function loadAll() {
    const raw = {};
    STORE_KEYS.forEach(function (k) { raw[k] = Store.read(k); });
    const m = Core.migrate(raw);
    S.settings = m.settings; S.queues = m.queues; S.draws = m.draws; S.modlog = m.modlog; S.playstate = m.playstate;
    const rep = m.report;
    if (rep.needsWrite) {
      const vs = Object.keys(rep.versions).map(function (k) { return rep.versions[k]; });
      const bname = vs.some(function (v) { return v === 1 || v === -1; }) ? 'backup_v1' : 'backup_v2';
      if (Store.getRaw(bname) === null) {
        const b = { at: Date.now(), versions: rep.versions };
        BACKUP_KEYS.forEach(function (k) { b[k] = Store.getRaw(k); });
        Store.set(bname, b);
      }
      saveAll();
      S.notices.migrate = { level: rep.dropped ? 'warn' : 'info', text: 'Upgraded saved data to ChatQ v3 format (lanes; ' + rep.kept + ' entries kept' +
        (rep.dropped ? ', ' + rep.dropped + ' unreadable item(s) dropped' : '') + '). The old data was copied to chatqueue_' + bname + '.' };
    }
    if (rep.newer.length && !S.notices.newer) S.notices.newer = { level: 'warn', text: 'Saved data comes from a newer ChatQ version; this version reads what it can.' };
  }
  function saveAll() {
    Store.set('settings', S.settings);
    const ql = {};
    lanes().forEach(function (l) { const q = Q(l.id); ql[l.id] = { entries: q.entries, picked: q.picked, seen: q.seen }; });
    Store.set('queues', { v: SCHEMA, lanes: ql });
    Store.set('draws', { v: SCHEMA, draws: S.draws.draws, banner: S.draws.banner });
    Store.set('modlog', { v: SCHEMA, lines: S.modlog.lines, clearArmedAt: S.modlog.clearArmedAt, clearArmedLane: S.modlog.clearArmedLane });
  }
  // ---- lanes ----
  function lanes() { return S.settings.lanes; }
  function laneById(id) { return lanes().find(function (l) { return l.id === id; }) || null; }
  function defLane() { return lanes()[0]; }
  function Q(id) { return S.queues[id] || (S.queues[id] = Core.sanitizeQueue(null)); }
  function multi() { return lanes().length > 1; }
  // The lane a command is for: the one it names; the default lane when it names none; null if it names one that does not exist
  // (so a stale command from another page can never hit the wrong lane).
  function laneStrict(cmd) {
    if (cmd && cmd.lane != null) return laneById(String(cmd.lane));
    return defLane();
  }
  function setLanes(s, newLanes) { s.settings = Core.sanitizeSettings(Object.assign({}, s.settings, { lanes: newLanes })); }
  function patchLane(s, id, patch) {
    const r = Core.updateLane(s.settings, id, patch);
    if (r.ok) setLanes(s, r.lanes);
    return r;
  }
  function laneInfo(l) { return { lane: l.id, laneName: multi() ? l.name : '' }; }
  // Read-modify-write so several tabs converge (last writer wins, but nobody writes a stale copy).
  function mutate(fn) {
    loadAll();
    const r = fn(S);
    saveAll();
    render();
    broadcastState();
    return r;
  }

  function effectiveKey() { return S.settings.key || KICK_CHAT_APP_KEY; }

  function setNotice(code, level, text, link) {
    if (!text) delete S.notices[code];
    else S.notices[code] = { level: level || 'warn', text: text, link: link || null };
    render(); broadcastState();
  }

  // ---------- commands (local on a host, sent over BroadcastChannel from the remote) ----------
  function act(cmd) {
    if (role === 'remote') {
      if (!bc) { setNotice('remote', 'bad', 'This browser cannot talk to the overlay (no BroadcastChannel).'); return; }
      bc.postMessage({ t: 'cmd', cmd: cmd });
      if (Date.now() - S.lastHostAt > 15000) setNotice('remote', 'bad', 'No overlay answered. Controls only work in the same browser as the overlay: add this page as an OBS Custom Browser Dock in the OBS that has the overlay.');
      return;
    }
    // A yt control from a page that does not host the player: tell the page that does (same browser, over the channel).
    if (cmd && cmd.op === 'yt' && !ctrls[cmd.lane] && bc && cmd.a !== 'approve' && cmd.a !== 'approveAll') { try { bc.postMessage({ t: 'cmd', cmd: cmd }); } catch (e) { /* ignore */ } }
    applyCmd(cmd);
  }

  function applyCmd(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    const now = Date.now();
    const lane = laneStrict(cmd);
    switch (cmd.op) {
      case 'done': if (lane) mutate(function () { Core.markDone(Q(lane.id), String(cmd.id), now); }); break;
      case 'remove': if (lane) mutate(function () { Core.removeEntry(Q(lane.id), String(cmd.id)); }); break;
      case 'approve': if (lane) mutate(function () { Core.setHeld(Q(lane.id), String(cmd.id), false); }); break;
      case 'clearAll': if (lane) mutate(function () { Core.clearAll(Q(lane.id)); }); break;
      case 'clearDone': if (lane) mutate(function () { Core.clearDone(Q(lane.id)); }); break;
      case 'pick': {
        if (!lane) break;
        const ok = mutate(function () { return Core.setPicked(Q(lane.id), cmd.id == null ? null : String(cmd.id)); });
        if (ok && cmd.announce === true && cmd.id != null) {
          const picked = Q(lane.id).entries.find(function (x) { return x.id === String(cmd.id); });
          if (picked) queueReply(Object.assign({ kind: 'picked', user: picked.user }, laneInfo(lane)));
        }
        break;
      }
      case 'open': if (lane) mutate(function (s) { patchLane(s, lane.id, { open: !!cmd.value }); }); break;
      case 'add':
        if (lane) mutate(function () { Core.addEntry(Q(lane.id), laneById(lane.id), { user: cmd.user, text: cmd.text, id: cmd.id, manual: true }, now); });
        break;
      case 'laneAdd': {
        const spec = cmd.spec && typeof cmd.spec === 'object' ? cmd.spec : {};
        const r = mutate(function (s) {
          const x = Core.addLane(s.settings, { id: spec.id, name: spec.name, command: spec.command, type: spec.type });
          if (x.ok) { setLanes(s, x.lanes); Q(x.lane.id); }
          return x;
        });
        setNotice('lane', r.ok ? null : 'warn', r.ok ? '' : r.error);
        if (!r.ok) setTimeout(function () { setNotice('lane', null); }, 8000);
        syncConnection();
        break;
      }
      case 'laneSet': {
        const r = mutate(function (s) { return patchLane(s, String(cmd.id), cmd.patch); });
        setNotice('lane', r.ok ? null : 'warn', r.ok ? '' : r.error);
        if (!r.ok) setTimeout(function () { setNotice('lane', null); }, 8000);
        break;
      }
      case 'laneDel': {
        const id = String(cmd.id);
        const r = mutate(function (s) {
          const x = Core.removeLane(s.settings, id);
          if (x.ok) { setLanes(s, x.lanes); delete s.queues[id]; }
          return x;
        });
        if (!r.ok) setNotice('lane', 'warn', r.error);
        else dropPlay(id);
        break;
      }
      case 'yt': {
        const c = YTM.cleanRemoteCommand(cmd);
        if (!c || !laneById(c.lane)) break;
        if (c.a === 'approve') { mutate(function () { Core.setHeld(Q(c.lane), c.id, false); }); break; }
        if (c.a === 'approveAll') { mutate(function () { Q(c.lane).entries.forEach(function (e) { if (e.status === 'open') { e.held = false; e.approved = true; } }); }); break; }
        const ctl = ctrls[c.lane];
        if (!ctl) break; // this page does not host that player (the page that does will act on the same message)
        if (c.a === 'skip') ctl.skip();
        else if (c.a === 'remove') ctl.remove();
        else if (c.a === 'pause') ctl.pause();
        else if (c.a === 'resume' || c.a === 'start') ctl.start();
        else if (c.a === 'volume') { ctl.setVolume(c.v); mutate(function (s) { patchLane(s, c.lane, { volume: c.v }); }); }
        break;
      }
      case 'settings': {
        const patch = cmd.patch && typeof cmd.patch === 'object' ? cmd.patch : {};
        mutate(function (s) {
          const merged = Object.assign({}, s.settings);
          ['overlayCount', 'theme', 'key', 'roomId', 'channel',
            'keyUrl', 'modCommands', 'drawCount', 'drawExclude', 'bannerSecs', 'nowCmd', 'nowSecs', 'jamendoId', 'chatSource', 'relayUrl', 'replies', 'replyTpl', 'replyClosed'].forEach(function (k) {
            if (Object.prototype.hasOwnProperty.call(patch, k)) merged[k] = patch[k];
          });
          // mod commands cannot be on while any lane command is a mod command word
          if (merged.modCommands && merged.lanes.some(function (l) { return Core.modCollision(l.command); })) merged.modCommands = false;
          s.settings = Core.sanitizeSettings(merged);
        });
        syncConnection();
        refreshRelayInfo();
        break;
      }
      case 'draw': if (lane) runDraw('streamer', lane.id); break;
      case 'banner':
        mutate(function (s) {
          if (!s.draws.banner) return;
          s.draws.banner.hidden = !cmd.value;
          if (cmd.value) s.draws.banner.at = now; // showing again restarts the auto-hide timer
        });
        break;
      case 'clearDraws': mutate(function (s) { s.draws = Core.sanitizeDraws(null); }); break;
      case 'connect': {
        const slug = Core.normalizeSlug(cmd.channel);
        if (cmd.channel != null && !slug && !S.settings.roomId) {
          setNotice('conn', 'bad', 'That does not look like a Kick channel name. Use letters, numbers, _ or -.');
          return;
        }
        mutate(function (s) { if (slug) s.settings.channel = slug; s.settings.connected = true; });
        syncConnection(true);
        break;
      }
      case 'disconnect': mutate(function (s) { s.settings.connected = false; }); syncConnection(); break;
      default: break;
    }
  }

  // Make the live connection match settings (channel/room/key + connected flag). Called after any change,
  // including changes made in another tab, so every tab in the same browser converges.
  // v3: which source to use. Kick sign-in only when it is selected, the relay origin is allowed by this
  // page's CSP, and this browser holds a session for that relay; otherwise the public feed (read-only).
  function relayUsable() {
    const st = S.settings;
    if (st.chatSource !== 'relay' || !st.relayUrl || !relaySource) return { ok: false, why: 'off' };
    if ((window.__chatqRelayOrigins || []).indexOf(st.relayUrl) === -1) return { ok: false, why: 'reload' };
    const c = relaySource.client(st.relayUrl);
    if (!c || !c.session()) return { ok: false, why: 'signedout' };
    return { ok: true, why: '', session: c.session() };
  }
  function syncConnection(force) {
    if (!isHost || !pusherSource) return;
    const st = S.settings;
    const ru = relayUsable();
    const useRelay = ru.ok;
    const want = st.connected && (useRelay || st.channel || st.roomId);
    const nextSource = useRelay ? relaySource : pusherSource;
    const other = useRelay ? pusherSource : relaySource;
    if (other && other.target) other.disconnect();
    source = nextSource;
    const cur = source.target;
    if (st.chatSource === 'relay' && !useRelay) {
      setNotice('relaysrc', 'warn', ru.why === 'reload' ? 'Kick sign-in is selected, but this page was loaded before the relay URL was set. Reload the page (and the OBS overlay).'
        : 'Kick sign-in is selected, but this browser is not signed in' + (st.relayUrl ? '' : ' (no relay URL set)') + '. Reading the public chat feed instead; replies are off.');
    } else if (S.notices.relaysrc) setNotice('relaysrc', null);
    if (!want) {
      lastTargetSig = '';
      if (cur) source.disconnect();
      if (!st.channel && !st.roomId && (role === 'overlay' || role === 'nowplaying')) setNotice('conn', 'bad', 'No channel set. Add ?channel=yourname to this URL.');
      refreshRelayInfo();
      return;
    }
    const next = useRelay ? { via: 'relay', relayUrl: st.relayUrl, slug: ru.session.user.slug || '' }
      : { channel: st.channel, roomId: st.roomId, key: effectiveKey(), keyUrl: st.keyUrl };
    const sig = JSON.stringify(next);
    // Don't retry a failed lookup/key on every storage event from another tab: only on a real change or Connect.
    if (!force && sig === lastTargetSig && cur) return;
    lastTargetSig = sig;
    setNotice('conn', null); setNotice('nomsgs', null); setNotice('key', null);
    // First run: the published file ships with no Kick chat key. Say so up front, in one line, instead of failing quietly.
    if (!useRelay && !effectiveKey() && !st.keyUrl) setNotice('key', 'bad', 'Setup needed: ChatQ has no Kick chat key yet, so it cannot read chat. Paste it in Settings, Kick chat key (one-time).', true);
    source.connect(next);
    refreshRelayInfo();
  }

  function onSourceEvent(ev) {
    switch (ev.type) {
      case 'status':
        S.status[ev.step] = { state: ev.state, detail: ev.detail };
        if (ev.step === 'sub' && ev.state === 'ok') setNotice('conn', null);
        renderStatus(); broadcastState();
        break;
      case 'count': S.status.msgs = ev.n; if (ev.n > 0 && S.notices.nomsgs) setNotice('nomsgs', null); renderStatus(); throttledBroadcast(); break;
      case 'notice': setNotice(ev.code, ev.level, ev.text, ev.link); break;
      case 'message': onChat(ev); break;
      case 'diag': S.diag = { shape: ev.shape, badges: ev.badges }; if (role === 'admin') renderDiag(); break;
      case 'relay': refreshRelayInfo(); break;
      default: break;
    }
  }

  /* ---------- onChat: where one chat message is handled (learn.html explains the whole flow) ----------
   * `ev` is the normalized message from the chat source: { user, text, id, badges, ... }. Both user and text are UNTRUSTED
   * (any viewer can type anything). We never put them in the page as HTML: every place that shows them uses textContent.
   * Order of checks: ignore duplicates and our own replies -> "!song" card -> mod commands -> "!pos" -> a lane command. */
  function onChat(ev) {
    if (ev.id) {
      if (seenLocal.has(ev.id)) return; // same message delivered twice to this tab
      seenLocal.add(ev.id);
      if (seenLocal.size > 2000) seenLocal.delete(seenLocal.values().next().value);
    }
    // Never react to ChatQ's own replies (by message id, marker, or broadcaster + same text).
    if (selfGuard.isOwn(ev)) return;
    // "!song": show the Now Playing card for a few seconds. Display only: it changes no list and never posts in chat.
    if (S.settings.nowCmd && Core.matchCommand(ev.text, S.settings.nowCmd) !== null) { if (role === 'nowplaying') popNowCard(); return; }
    if (S.settings.modCommands) {
      const word = Core.parseModCommand(ev.text, defLane().command);
      if (word) { onModCommand(word, ev); return; } // a mod command is never also a join
    }
    const replying = ev.via === 'relay' && S.settings.replies;
    const msgId = ev.id ? ev.platform + ':' + ev.id : null;
    const posFree = lanes().every(function (l) { return l.command.toLowerCase() !== POS_COMMAND; });
    if (replying && posFree && Core.matchCommand(ev.text, POS_COMMAND) !== null) {
      // !pos changes nothing; the shared "seen" list makes sure only one listening page answers it.
      const first = mutate(function () { return msgId ? Core.markSeen(Q(defLane().id), msgId) : true; });
      if (!first) return;
      const user = Core.cleanUser(ev.user);
      const arg = Core.commandArg(ev.text);
      const named = arg ? Core.findLane(S.settings, arg) : null;
      const cand = named ? [named] : lanes();
      const found = cand.find(function (l) { return Core.openEntries(Q(l.id)).some(function (e) { return Core.nameKey(e.user) === Core.nameKey(user); }); });
      queueReply(Object.assign({ kind: found ? 'pos' : 'notin', user: user }, laneInfo(found || cand[0])));
      return;
    }
    // Does the message start with one of the lane commands? (core.js decides; null = just chat, ignore it.)
    const routed = Core.routeCommand(S.settings, ev.text);
    if (!routed) return;
    const laneId = routed.lane.id;
    if (routed.lane.type === 'jamendo') { onJamendoRequest(routed, ev, msgId, replying); return; }
    // mutate() = load the saved queues, run this function, save them again and redraw. addEntry() applies the lane's rules
    // (limits, cooldown, cleaning the text) and tells us what happened in r.
    const r = mutate(function () {
      const ln = laneById(laneId);
      return ln ? Core.addEntry(Q(laneId), ln, { user: ev.user, text: routed.rest, msgId: msgId, badges: ev.badges }, Date.now()) : null;
    });
    const ln = laneById(laneId);
    if (!replying || !r || !ln) return;
    if (r.ok) queueReply(Object.assign({ kind: r.action === 'added' ? 'joined' : 'already', user: r.entry.user, text: r.entry.text }, laneInfo(ln)));
    else if (r.reason === 'closed' && S.settings.replyClosed) queueReply(Object.assign({ kind: 'closed', user: Core.cleanUser(ev.user) }, laneInfo(ln)));
    // anything else (an id that is not a video id, caps, full) is ignored silently
  }

  /* ---------- Jamendo lane: search words -> Jamendo API (the streamer's OWN key) -> queue the top result, held for approval ----------
   * Order, so the API is only called when the request could actually be queued: (1) a dry run of the lane's rules on a COPY of the
   * queue (limit, cooldown, closed, full); (2) claim the chat message id so only ONE listening page does the lookup; (3) one
   * GET to api.jamendo.com with the key and the words encoded; (4) the answer is reduced by Core.sanitizeJamendoTrack (id digits,
   * text cleaned, audio address only from Jamendo's audio host) before anything is stored. No key = nothing happens (a notice). */
  let jamFetch = function (url) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : null;
    return fetch(url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (timer) clearTimeout(timer); if (!r.ok) throw new Error('http ' + r.status); return r.json(); });
  };
  let jamBusy = 0;
  function onJamendoRequest(routed, ev, msgId, replying) {
    const ln = laneById(routed.lane.id);
    if (!ln || !ln.open) return;
    const key = S.settings.jamendoId;
    if (!key) { setNotice('jam', 'warn', 'The Jamendo lane needs your own free Jamendo client_id: paste it in Settings (devportal.jamendo.com).'); return; }
    const url = Core.jamendoSearchUrl(key, routed.rest);
    if (!url || jamBusy >= 3) return;
    const dry = Core.sanitizeQueue(JSON.parse(JSON.stringify(Q(ln.id))));
    const probe = Core.addTrack(dry, ln, { user: ev.user, track: { id: '1', name: 'x', audio: 'https://prod-1.storage.jamendo.com/?trackid=1' } }, Date.now());
    if (!probe.ok) return;
    const first = mutate(function () { return msgId ? Core.markSeen(Q(ln.id), msgId) : true; });
    if (!first) return;
    jamBusy++;
    jamFetch(url).then(function (j) {
      const res = j && Array.isArray(j.results) ? j.results[0] : null;
      const track = Core.sanitizeJamendoTrack(res);
      if (!track) return;
      const r = mutate(function () { const l2 = laneById(ln.id); return l2 ? Core.addTrack(Q(ln.id), l2, { user: ev.user, track: res, badges: ev.badges }, Date.now()) : null; });
      if (replying && r && r.ok) queueReply(Object.assign({ kind: 'joined', user: r.entry.user, text: r.entry.text }, laneInfo(ln)));
    }).catch(function () { /* offline, blocked or a bad key: ignore silently (the streamer sees nothing queued) */ })
      .then(function () { jamBusy = Math.max(0, jamBusy - 1); });
  }

  /* ---------- v3: replies (only through Kick sign-in, only when switched on) ----------
   * One page per browser sends (the holder of the Web Lock "chatq-reply-sender"); other listening pages
   * hand their replies to it over the BroadcastChannel. The outbox enforces the rate limits. */
  const selfGuard = R.createSelfGuard();
  let isLeader = false, leaderAbort = null;
  const outbox = R.createOutbox({
    send: function (text) {
      selfGuard.noteSent(text, null); // before sending: Kick's webhook echo can arrive before the reply returns
      return relaySource.send(text).then(function (res) { if (res && res.messageId) selfGuard.noteSent(null, res.messageId); return res; });
    },
    resolve: function (item) {
      loadAll();
      const open = Core.openEntries(Q(item.lane && laneById(item.lane) ? item.lane : defLane().id));
      const key = Core.nameKey(item.user || '');
      const i = open.findIndex(function (e) { return Core.nameKey(e.user) === key; });
      return i < 0 ? null : { pos: i + 1, count: open.length };
    },
    templates: function () { return S.settings.replyTpl || R.DEFAULT_TEMPLATES; },
    onLog: function (l) { S.replyLog.push(l); if (S.replyLog.length > 30) S.replyLog.shift(); render(); },
    onError: function (code) {
      if (code === 'sending_disabled' || code === 'relay_send_disabled') {
        mutate(function (s) { s.settings.replies = false; });
        setNotice('reply', 'bad', code === 'relay_send_disabled' ? 'Replies turned off: the relay operator has sending disabled.' : 'Replies turned off: this sign-in does not allow sending (chat:write).');
        refreshRelayInfo();
      }
    }
  });
  // Read-only diagnostics for tests and troubleshooting (no tokens, no chat text).
  window.__chatqState = function () {
    return { role: role, source: source === relaySource ? 'relay' : source === pusherSource ? 'pusher' : 'none', target: !!(source && source.target),
      relay: Object.assign({}, S.relay), replies: S.settings.replies, leader: isLeader, outbox: outbox.size, effective: repliesEffective(),
      clientStatus: relaySource && S.settings.relayUrl && relaySource.client(S.settings.relayUrl) ? relaySource.client(S.settings.relayUrl).status : null };
  };
  function repliesEffective() {
    return isHost && S.settings.replies === true && !!relaySource && source === relaySource && !!relaySource.target && S.relay.canSend && S.relay.connected;
  }
  function updateLeadership() {
    const want = repliesEffective();
    const locks = navigator.locks && typeof navigator.locks.request === 'function' ? navigator.locks : null;
    if (!want) {
      if (leaderAbort) { leaderAbort.abort(); leaderAbort = null; }
      isLeader = false; outbox.clear();
      return;
    }
    if (!locks) { isLeader = role === 'admin'; return; } // no Web Locks: only the main page sends
    if (leaderAbort) return;
    const ac = new AbortController();
    leaderAbort = ac;
    locks.request('chatq-reply-sender', { signal: ac.signal }, function () {
      if (ac.signal.aborted) return null;
      isLeader = true; render();
      return new Promise(function (resolve) { ac.signal.addEventListener('abort', function () { isLeader = false; resolve(); }); });
    }).catch(function () { if (leaderAbort === ac) { isLeader = false; leaderAbort = null; } });
  }
  function validReplyItem(it) {
    if (!it || typeof it !== 'object' || R.KINDS.indexOf(it.kind) === -1) return null;
    const out = { kind: it.kind, user: Core.cleanUser(typeof it.user === 'string' ? it.user : '') };
    if (typeof it.lane === 'string' && Core.validId(it.lane)) out.lane = it.lane;
    if (typeof it.laneName === 'string' && it.laneName) out.laneName = Core.cleanText(it.laneName, 24);
    if (typeof it.text === 'string') out.text = Core.cleanText(it.text, 200);
    if (Array.isArray(it.users)) out.users = it.users.slice(0, 20).filter(function (u) { return typeof u === 'string'; }).map(Core.cleanUser);
    return out;
  }
  function queueReply(item) {
    if (!isHost || !S.settings.replies) return;
    const it = validReplyItem(item);
    if (!it) return;
    if (isLeader && repliesEffective()) outbox.push(it);
    else if (bc) { try { bc.postMessage({ t: 'reply', item: it }); } catch (e) { /* ignore */ } }
  }
  // Updates S.relay from the sign-in client (async: reads the relay's /config once). Several refreshes can
  // overlap (sign-in finishing, socket status changes); only the NEWEST one is applied, so a slow older
  // answer can never flip the state back (e.g. briefly disable the Reply switch).
  let relayGen = 0;
  function refreshRelayInfo() {
    if (!isHost || !relaySource) { updateLeadership(); return; }
    const gen = ++relayGen;
    const st = S.settings;
    const c = st.relayUrl && (window.__chatqRelayOrigins || []).indexOf(st.relayUrl) !== -1 ? relaySource.client(st.relayUrl) : null;
    if (!c) {
      S.relay = { configured: !!st.relayUrl, signedIn: false, name: '', slug: '', canSend: false, reason: st.relayUrl ? 'reload' : 'no_relay', connected: false };
      updateLeadership(); render(); broadcastState(); return;
    }
    c.canSend().then(function (cs) { return cs; }, function () { return { ok: false, reason: 'relay_unreachable' }; }).then(function (cs) {
      if (gen !== relayGen) return; // superseded by a newer refresh
      const sess = c.session();
      S.relay = { configured: true, signedIn: !!sess, name: sess ? Core.cleanText(sess.user.name || '', 40) : '', slug: sess ? Core.cleanText(sess.user.slug || '', 40) : '',
        canSend: !!cs.ok && !!sess, reason: cs.reason || '', connected: c.status === 'connected' && source === relaySource && !!relaySource.target };
      updateLeadership(); render(); broadcastState();
    });
  }

  // Mod commands typed in chat. They only change local state and never post anything to chat.
  // Privilege comes ONLY from the (unverified) badges on the normalized event: see Core.isModSender.
  function onModCommand(word, ev) {
    if (!Core.isModSender({ badges: ev.badges })) return; // fail closed
    if (!Core.rateOk(modRate, word, Date.now(), MOD_RATE_MS)) return;
    const by = Core.cleanUser(ev.user);
    const msgId = ev.id ? ev.platform + ':' + ev.id : null;
    // "!next" works on the default lane; "!next songs" on the lane named songs (its name, id or command).
    const arg = Core.commandArg(ev.text);
    const target = arg ? Core.findLane(S.settings, arg) : defLane();
    let drawLane = null;
    mutate(function (s) {
      // same message id seen by the other listening page (admin + overlay) -> it already ran there
      if (msgId && !Core.markSeen(Q(defLane().id), msgId)) return;
      const now = Date.now();
      let line = '!' + word + ' by ' + by + ': ';
      const ln = target ? laneById(target.id) : null;
      if (!ln) { line += 'no such lane "' + Core.cleanText(arg, 24) + '"'; Core.addModLog(s.modlog, now, line); return; }
      const q = Q(ln.id);
      const tag = multi() ? '[' + ln.name + '] ' : '';
      if (word === 'next') {
        const first = Core.openEntries(q)[0];
        if (first) { Core.markDone(q, first.id, now); line += tag + first.user + ' marked done'; } else line += tag + 'queue is empty';
      } else if (word === 'clear') {
        const n = Core.openEntries(q).length;
        if (s.modlog.clearArmedAt && now - s.modlog.clearArmedAt <= CLEAR_ARM_MS && s.modlog.clearArmedLane === ln.id) {
          Core.clearOpen(q); s.modlog.clearArmedAt = 0; line += tag + 'cleared ' + n + ' open entries';
        } else {
          s.modlog.clearArmedAt = now; s.modlog.clearArmedLane = ln.id; line += tag + 'waiting for a second !clear within ' + (CLEAR_ARM_MS / 1000) + 's (' + n + ' open entries)';
        }
      } else if (word === 'open') { patchLane(s, ln.id, { open: true }); line += tag + 'queue opened'; }
      else if (word === 'close') { patchLane(s, ln.id, { open: false }); line += tag + 'queue closed'; }
      else if (word === 'draw') { drawLane = ln.id; line += tag + 'draw started'; }
      Core.addModLog(s.modlog, now, line);
    });
    if (drawLane) runDraw('!draw by ' + by, drawLane);
  }

  // SHA-256 as lowercase hex via WebCrypto. crypto.subtle only exists in secure contexts.
  function sha256Hex(str) {
    const sub = window.crypto && window.crypto.subtle;
    if (!sub || typeof TextEncoder !== 'function') return Promise.reject(new Error('Draws need SHA-256 (crypto.subtle), which this browser only offers on https://, on localhost or for a local file. Open ChatQ from one of those.'));
    return sub.digest('SHA-256', new TextEncoder().encode(str)).then(function (buf) {
      return Array.from(new Uint8Array(buf), function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
    });
  }

  // Giveaway draw on a host page: pick from the open entries, store a verifiable record, show the banner.
  function runDraw(by, laneArg) {
    if (drawBusy) return Promise.resolve(null);
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') { setNotice('draw', 'bad', 'This browser has no secure random generator (crypto.getRandomValues), so it cannot draw.'); return Promise.resolve(null); }
    drawBusy = true;
    loadAll();
    const st = S.settings;
    const dl = laneById(laneArg) || defLane();
    const pool = Core.drawPool(Q(dl.id), st.drawExclude ? Core.previousWinners(S.draws, dl.id) : []);
    if (!pool.length) {
      drawBusy = false;
      setNotice('draw', 'warn', Core.openEntries(Q(dl.id)).length ? 'Everyone open in the queue has already won (turn off "Exclude previous winners" or clear the history).' : 'Nobody in the queue to draw from.');
      setTimeout(function () { setNotice('draw', null); }, 6000);
      return Promise.resolve(null);
    }
    const users = pool.map(function (p) { return p.key; });
    const seed = Core.seedHex(function (b) { return window.crypto.getRandomValues(b); });
    const count = Math.min(st.drawCount, users.length);
    return Core.drawWinners(seed, users, count, sha256Hex).then(function (res) {
      const at = Date.now();
      const rec = {
        id: 'd' + at.toString(36) + seed.slice(0, 6), at: at, seed: seed, listHash: res.listHash, size: users.length, users: users,
        count: st.drawCount, exclude: st.drawExclude, by: by, lane: dl.id,
        manual: pool.filter(function (p) { return p.entry.src === 'manual'; }).length,
        winners: res.winners.map(function (w) { return { user: pool[w.index].entry.user, key: w.key, index: w.index, k: w.k, counter: w.counter }; })
      };
      mutate(function (s) {
        Core.addDrawRecord(s.draws, rec);
        // highlight the first winner in the list (like Pick random; nobody is removed or marked done)
        const first = Core.openEntries(Q(dl.id)).find(function (e) { return Core.canonicalUser(e.user) === rec.winners[0].key; });
        if (first) Core.setPicked(Q(dl.id), first.id);
      });
      setNotice('draw', null);
      queueReply(Object.assign({ kind: 'winner', users: rec.winners.map(function (w) { return w.user; }) }, laneInfo(dl)));
      return rec;
    }).catch(function (e) {
      setNotice('draw', 'bad', e && e.message ? e.message : 'The draw failed.');
      return null;
    }).finally(function () { drawBusy = false; render(); }); // re-render: the button was drawn while busy
  }

  // ---------- BroadcastChannel: overlay (host) <-> remote panel in the same browser ----------
  function snapshot() {
    const ql = {};
    lanes().forEach(function (l) { const q = Q(l.id); ql[l.id] = { entries: q.entries, picked: q.picked, seen: [] }; });
    return { t: 'state', hostId: hostId, role: role, settings: S.settings, queues: { v: SCHEMA, lanes: ql },
      draws: { draws: S.draws.draws, banner: S.draws.banner }, modlog: S.modlog,
      status: S.status, notices: S.notices, connected: !!(source && source.target), at: Date.now(),
      relay: S.relay, repliesActive: repliesEffective() };
  }
  function broadcastState() { if (bc && isHost) { try { bc.postMessage(snapshot()); } catch (e) { console.error(e); } } }
  let bTimer = null;
  function throttledBroadcast() { if (!bTimer) bTimer = setTimeout(function () { bTimer = null; broadcastState(); }, 500); }

  function setupChannel() {
    if (typeof BroadcastChannel !== 'function') return;
    try { bc = new BroadcastChannel('chatqueue'); } catch (e) { bc = null; return; }
    bc.onmessage = function (m) {
      const d = m.data;
      if (!d || typeof d !== 'object') return;
      if (isHost) {
        if (d.t === 'hello') { broadcastState(); announce(); }
        else if (d.t === 'cmd') applyCmd(d.cmd);
        else if (d.t === 'pstate') gotPeer(d);
        else if (d.t === 'reply') { const it = validReplyItem(d.item); if (it && isLeader && repliesEffective()) outbox.push(it); }
      } else if (role === 'remote' && d.t === 'pstate') {
        gotPeer(d);
      } else if (role === 'remote' && d.t === 'state') {
        S.lastHostAt = Date.now();
        S.settings = Core.sanitizeSettings(d.settings);
        S.queues = Core.sanitizeQueues(d.queues, S.settings.lanes);
        S.draws = Core.sanitizeDraws(d.draws);
        S.modlog = Core.sanitizeModlog(d.modlog);
        if (d.status && typeof d.status === 'object') S.status = d.status;
        S.remoteNotices = d.notices && typeof d.notices === 'object' ? d.notices : {};
        S.remoteRole = d.role; S.remoteConnected = !!d.connected;
        if (d.relay && typeof d.relay === 'object') S.relay = d.relay;
        if (typeof d.repliesActive === 'boolean') S.remoteRepliesActive = d.repliesActive;
        delete S.notices.remote;
        render();
      }
    };
  }

  // ---------- URL params -> settings (applied only when they change, so dock edits survive reloads) ----------
  function applyUrlSettings() {
    const pick = {};
    // (keyUrl and mod are new in v2; a v1 URL without them gives the same signature as before)
    ['channel', 'cmd', 'text', 'max', 'room', 'key', 'keyUrl', 'mod', 'sr', 'srmax', 'srcool', 'song', 'songsecs', 'spotify', 'sc', 'jam'].forEach(function (k) { if (P.has(k)) pick[k] = P.get(k); });
    const sig = Object.keys(pick).length ? JSON.stringify(pick) : '';
    if (!sig || sig === S.settings.urlSig) return;
    mutate(function (s) {
      const m = Object.assign({}, s.settings, { urlSig: sig });
      if (pick.channel != null) { m.channel = pick.channel; m.connected = true; }
      // cmd / text / max / title in the URL are about the FIRST lane (the one every install has)
      const lp = {};
      if (pick.cmd != null && Core.normalizeCommand(pick.cmd)) lp.command = pick.cmd;
      if (pick.text != null) lp.textMode = pick.text !== '0' && pick.text !== 'false';
      if (pick.max != null) lp.maxEntries = pick.max;
      if (Object.keys(lp).length) { const ur = Core.updateLane(m, m.lanes[0].id, lp); if (ur.ok) m.lanes = ur.lanes; }
      // sr / srmax / srcool: the SONG lane, same idea as cmd above. "?sr=!sr" makes sure a songs lane exists with that command
      // (it is created if there is none); srmax = requests per viewer, srcool = cooldown in seconds. song / songsecs: the
      // "!song" card command and how long the card stays up ("song=0" turns it off).
      if (pick.song != null) { m.nowCmd = pick.song === '0' || pick.song === 'false' ? '' : pick.song; }
      if (pick.songsecs != null) m.nowSecs = pick.songsecs;
      if (pick.sr != null || pick.srmax != null || pick.srcool != null) {
        const sp = {};
        if (pick.srmax != null) sp.perViewer = pick.srmax;
        if (pick.srcool != null) sp.cooldownSecs = pick.srcool;
        const have = m.lanes.find(function (l) { return l.type === 'songs'; });
        if (have) {
          if (pick.sr != null && Core.normalizeCommand(pick.sr)) sp.command = pick.sr;
          const ur = Core.updateLane(m, have.id, sp); if (ur.ok) m.lanes = ur.lanes;
        } else if (pick.sr != null && Core.normalizeCommand(pick.sr)) {
          const ar = Core.addLane(m, Object.assign({ name: 'Songs', command: pick.sr, type: 'songs' }, sp)); if (ar.ok) m.lanes = ar.lanes;
        }
      }
      // spotify / sc / jam: make sure a provider lane of that type exists, with that command (empty value = its default command)
      [['spotify', 'spotify'], ['sc', 'soundcloud'], ['jam', 'jamendo']].forEach(function (pr) {
        if (pick[pr[0]] == null) return;
        const cmd = Core.normalizeCommand(pick[pr[0]]) || Core.defaultLane(Core.laneDefaults(pr[1])).command;
        const have = m.lanes.find(function (l) { return l.type === pr[1]; });
        const r = have ? Core.updateLane(m, have.id, { command: cmd }) : Core.addLane(m, { name: Core.laneDefaults(pr[1]).name, command: cmd, type: pr[1] });
        if (r.ok) m.lanes = r.lanes;
      });
      if (pick.room != null) { m.roomId = pick.room; m.connected = true; }
      if (pick.key != null) m.key = pick.key;
      // keyUrl: on the admin page it is NOT applied here; applyUrlKeyUrl() asks first. (Overlay / Now Playing URLs are made by the admin page.)
      if (pick.keyUrl != null && role !== 'admin') m.keyUrl = pick.keyUrl; // invalid (not https://) -> '' (off)
      if (pick.mod != null) m.modCommands = pick.mod === '1' || pick.mod === 'true';
      s.settings = Core.sanitizeSettings(m);
      if (pick.keyUrl && role !== 'admin' && !s.settings.keyUrl) S.notices.keyurl = { level: 'warn', text: 'The keyUrl in this URL was ignored: it must be a plain https:// address.' };
      if (pick.mod != null && m.modCommands && !s.settings.modCommands) {
        S.notices.mod = { level: 'warn', text: 'Mod commands stay off: a lane command is also a mod command word. Change the join command first.' };
      }
    });
  }

  /* ---------- rendering ---------- */
  function applyTheme() {
    const t = P.get('theme') === 'light' || P.get('theme') === 'dark' ? P.get('theme') : S.settings.theme;
    document.documentElement.setAttribute('data-theme', t);
  }

  // Keyed list render: reuses nodes, animates enter/leave on the overlay.
  function renderKeyed(ol, items, build, update, animate) {
    const map = ol._map || (ol._map = new Map());
    const keep = new Set();
    let prev = null;
    items.forEach(function (item, i) {
      let li = map.get(item.id);
      if (!li) { li = build(item); map.set(item.id, li); if (animate) li.classList.add('enter'); }
      li.classList.remove('leave');
      update(li, item, i);
      keep.add(item.id);
      const at = prev ? prev.nextSibling : ol.firstChild;
      if (li !== at) ol.insertBefore(li, at);
      prev = li;
    });
    map.forEach(function (li, id) {
      if (keep.has(id)) return;
      map.delete(id);
      if (animate) {
        li.classList.add('leave'); li.setAttribute('aria-hidden', 'true');
        setTimeout(function () { if (li.parentNode === ol) ol.removeChild(li); }, 320);
      } else if (li.parentNode === ol) ol.removeChild(li);
    });
  }

  function renderStatus() {
    if (role !== 'admin' && role !== 'remote') return;
    const st = S.status || {};
    [['stLookup', 'lookup', 'Lookup'], ['stSocket', 'socket', 'Socket'], ['stSub', 'sub', 'Chat']].forEach(function (x) {
      const n = $(x[0]); const s = st[x[1]] || { state: 'idle', detail: '' };
      n.dataset.state = s.state || 'idle';
      n.textContent = x[2] + (s.detail ? ': ' + s.detail : '');
      n.title = s.detail || '';
    });
    const m = $('stMsgs');
    m.textContent = 'Msgs seen: ' + (st.msgs || 0);
    m.dataset.state = st.msgs > 0 ? 'ok' : 'idle';
  }

  function renderNotices() {
    const box = $('notice');
    box.textContent = '';
    const all = Object.assign({}, role === 'remote' ? (S.remoteNotices || {}) : {}, S.notices);
    if (ytLanes().length && !window.__chatqYt) all.ytcsp = { level: 'warn', text: 'A YouTube lane exists, but this page was loaded before it was created, so its security policy blocks the player and the thumbnails. Reload this page (and the OBS overlay).' };
    const mu = window.__chatqMusic || {};
    Core.MUSIC_TYPES.forEach(function (ty) { if (lanes().some(function (l) { return l.type === ty; }) && !mu[ty]) all['csp_' + ty] = { level: 'warn', text: 'A ' + ty + ' lane exists, but this page was loaded before it was created, so its security policy blocks that provider. Reload this page (and the OBS overlay).' }; });
    Object.keys(all).forEach(function (k) {
      const n = all[k]; if (!n || !n.text) return;
      const p = el('p', n.level === 'bad' ? 'bad' : n.level === 'info' ? 'info' : '', n.text);
      if (n.link) { p.appendChild(document.createTextNode(' ')); const a = el('a', '', 'How to fix'); a.href = README_KEY_URL; a.target = '_blank'; a.rel = 'noopener'; p.appendChild(a); }
      box.appendChild(p);
    });
  }

  const armTimers = {};
  function confirmTwice(btn, label, armedLabel, fn) {
    if (btn.classList.contains('armed')) {
      clearTimeout(armTimers[btn.id]); btn.classList.remove('armed'); btn.textContent = label; fn();
      return;
    }
    btn.classList.add('armed'); btn.textContent = armedLabel;
    armTimers[btn.id] = setTimeout(function () { btn.classList.remove('armed'); btn.textContent = label; }, 4000);
  }

  // Client-side CSV download (nothing is uploaded). The UTF-8 BOM lets Excel read non-ASCII names correctly.
  function downloadCsv(name, csv) {
    try {
      const blob = new Blob([String.fromCharCode(0xFEFF) + csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    } catch (e) {
      setNotice('csv', 'bad', 'This browser could not save the CSV file (some OBS docks block downloads; use a normal browser tab).');
    }
  }

  function buildRow(e) {
    const li = el('li', 'row');
    li.dataset.id = e.id;
    li.appendChild(el('span', 'pos'));
    const main = el('div', 'main');
    const user = el('div', 'user'); user.appendChild(el('span', 'name')); main.appendChild(user);
    const text = el('div', 'text'); text.dir = 'auto'; main.appendChild(text);
    main.appendChild(el('div', 'meta'));
    li.appendChild(main);
    const acts = el('div', 'acts');
    const ok = el('button', 'btn small primary', 'Approve'); ok.type = 'button'; ok.dataset.act = 'approve'; ok.hidden = true;
    const done = el('button', 'btn small', 'Done'); done.type = 'button'; done.dataset.act = 'done';
    const rm = el('button', 'btn small danger', 'Remove'); rm.type = 'button'; rm.dataset.act = 'remove';
    acts.appendChild(ok); acts.appendChild(done); acts.appendChild(rm);
    li.appendChild(acts);
    return li;
  }
  // A YouTube thumbnail: the URL is built from a validated 11-character id only, never from chat text.
  function thumbNode(vid, cls) {
    const img = el('img', cls);
    img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
    img.dataset.vid = vid; img.src = Core.thumbUrl(vid);
    return img;
  }
  function setThumb(li, before, vid, cls) {
    let img = li.querySelector('img.' + cls);
    if (!vid) { if (img) { img.remove(); li.classList.remove('hasthumb'); } return; }
    if (img && img.dataset.vid === vid) return;
    if (img) img.remove();
    img = thumbNode(vid, cls);
    li.insertBefore(img, before); li.classList.add('hasthumb');
  }
  function updateRow(li, e, i, isDone) {
    const now = Date.now();
    li.querySelector('.pos').textContent = isDone ? String.fromCharCode(0x2713) : String(i + 1);
    const name = li.querySelector('.name'); if (name.textContent !== e.user) name.textContent = e.user;
    const userBox = li.querySelector('.user');
    const picked = !isDone && Q(curLane().id).picked === e.id;
    li.classList.toggle('picked', picked);
    li.classList.toggle('held', !isDone && !!e.held);
    let tag = userBox.querySelector('.tag.pk');
    if (picked && !tag) { tag = el('span', 'tag pk', 'PICKED'); userBox.appendChild(tag); }
    if (!picked && tag) tag.remove();
    const ps = !isDone && e.vid ? playerStatus(curLane().id) : null;
    const nowPlaying = !!(ps && ps.id === e.id && (ps.phase === 'playing' || ps.phase === 'paused' || ps.phase === 'loading' || ps.phase === 'cued'));
    let ntag = userBox.querySelector('.tag.np');
    if (nowPlaying && !ntag) { ntag = el('span', 'tag np', 'NOW'); userBox.appendChild(ntag); }
    if (!nowPlaying && ntag) ntag.remove();
    let ptag = userBox.querySelector('.tag.pv');
    if (e.prov && !ptag) { ptag = el('span', 'tag pv', ''); userBox.appendChild(ptag); }
    if (ptag) { if (e.prov) setTextIf(ptag, MUSIC_LABEL[e.prov] || e.prov); else ptag.remove(); }
    let htag = userBox.querySelector('.tag.hd');
    if (!isDone && e.held && !htag) { htag = el('span', 'tag warn hd', 'HELD'); userBox.appendChild(htag); }
    if ((isDone || !e.held) && htag) htag.remove();
    setThumb(li, li.querySelector('.main'), window.__chatqImg ? e.vid : '', 'thumb');
    const t = li.querySelector('.text'); t.textContent = e.text; t.hidden = !e.text;
    li.querySelector('.meta').textContent = isDone ? 'done ' + Core.formatAgo(now - (e.doneAt || now)) + (e.doneAt && now - e.doneAt >= 60000 ? ' ago' : '') + (e.err != null ? ", couldn't be played here" : '')
      : 'joined ' + Core.formatAgo(now - e.joinedAt) + (now - e.joinedAt >= 60000 ? ' ago' : '') +
        (e.src === 'manual' ? ', added by hand' : '') + (e.badges && e.badges.length ? ', badges (unverified): ' + e.badges.join(' ') : '');
    const ap = li.querySelector('[data-act="approve"]');
    ap.hidden = isDone || !e.held;
    ap.setAttribute('aria-label', 'Approve ' + e.user + ' to play');
    const d = li.querySelector('[data-act="done"]');
    d.hidden = isDone;
    d.setAttribute('aria-label', 'Mark ' + e.user + ' done');
    li.querySelector('[data-act="remove"]').setAttribute('aria-label', 'Remove ' + e.user);
  }

  let ovPick = '';            // the admin's "Overlay shows" choice ('' = all lanes)
  // The parts of an OBS URL that every ChatQ page needs to listen to chat the same way (the OBS browser is a separate browser,
  // so it cannot read this page's settings: they travel in the URL).
  function songsLane() { return lanes().find(function (l) { return l.type === 'songs'; }) || null; }
  function sharedUrlParams(q) {
    const st = S.settings;
    const L0 = defLane();
    if (st.channel) q.set('channel', st.channel);
    if (st.roomId) q.set('room', st.roomId);
    if (L0.type === 'text' && L0.command !== '!q') q.set('cmd', L0.command); // cmd / text describe the default TEXT lane
    if (L0.type === 'text' && !L0.textMode) q.set('text', '0');
    if (st.key) q.set('key', st.key);
    if (st.keyUrl) q.set('keyUrl', st.keyUrl);
    if (st.modCommands) q.set('mod', '1');
    if (st.chatSource === 'relay' && st.relayUrl) { q.set('src', 'relay'); q.set('relay', st.relayUrl); }
    const sl = songsLane();
    if (sl) { q.set('sr', sl.command); q.set('srmax', String(sl.perViewer)); q.set('srcool', String(sl.cooldownSecs)); }
    lanes().forEach(function (l) { if (Core.isMusic(l.type)) q.set({ spotify: 'spotify', soundcloud: 'sc', jamendo: 'jam' }[l.type], l.command); });
    if (st.nowCmd) { q.set('song', st.nowCmd); q.set('songsecs', String(st.nowSecs)); }
  }
  function overlayUrl() {
    const base = location.href.split(/[?#]/)[0];
    const q = new URLSearchParams();
    const st = S.settings;
    const L0 = defLane();
    sharedUrlParams(q);
    const pl = laneById(ovPick);
    if (pl) q.set('lane', pl.id);
    if (lanes().some(function (l) { return l.type === 'youtube'; })) q.set('yt', '1');
    if (pl && pl.type === 'youtube') q.set('player', '1');
    q.set('admin', 'false'); q.set('bg', 'transparent');
    q.set('theme', st.theme); q.set('rows', String(st.overlayCount));
    if (!pl && L0.name !== 'Queue' && !multi()) q.set('title', L0.name);
    return base + '?' + q.toString();
  }
  // The Now Playing card for OBS: a second Browser Source next to (or instead of) the queue overlay.
  function nowUrl() {
    const q = new URLSearchParams();
    sharedUrlParams(q);
    const sl = songsLane() || laneById(ovPick) || defLane();
    q.set('view', 'nowplaying'); q.set('lane', sl.id); q.set('bg', 'transparent'); q.set('theme', S.settings.theme);
    if (lanes().some(function (l) { return l.type === 'youtube'; })) q.set('yt', '1');
    return location.href.split(/[?#]/)[0] + '?' + q.toString();
  }
  function remoteUrl() {
    return location.href.split(/[?#]/)[0] + '?view=remote&theme=' + S.settings.theme + (lanes().some(function (l) { return l.type === 'youtube'; }) ? '&yt=1' : '');
  }

  function fmtTime(t) { const d = new Date(t); return isNaN(d.getTime()) || !t ? '?' : d.toLocaleString(); }
  function latestDraw() { const id = curLane().id; const d = S.draws.draws.filter(function (x) { return x.lane === id; }); return d.length ? d[d.length - 1] : null; }
  function laneName(id) { const l = laneById(id); return l ? l.name : id; }
  function bannerVisible(now) {
    const b = S.draws.banner;
    const rec = b && S.draws.draws.find(function (d) { return d.id === b.id; });
    if (!rec || b.hidden) return null;
    const secs = S.settings.bannerSecs;
    if (secs > 0 && now >= b.at + secs * 1000) return null;
    return { rec: rec, hideAt: secs > 0 ? b.at + secs * 1000 : 0 };
  }

  // Verify panel: recompute list hash + winners from what is typed in the panel (seed, list, count).
  function loadVerify(rec) {
    $('vSeed').value = rec.seed;
    $('vCount').value = String(rec.winners.length);
    $('vList').value = rec.users ? rec.users.join('\n') : '';
    $('vOut').textContent = rec.users ? 'Loaded the draw from ' + fmtTime(rec.at) + '. Press Verify.' : 'This older draw no longer stores its entry list (only the newest ' + DRAW_USERS_KEEP + ' do). Paste the list from your CSV export or a saved copy.';
    $('vOut')._expect = rec;
    $('verifyBox').open = true;
  }
  function runVerify() {
    const out = $('vOut');
    const seed = $('vSeed').value.trim().toLowerCase();
    const users = $('vList').value.split('\n').map(function (x) { return Core.canonicalUser(x.trim()); }).filter(function (x) { return x; });
    const count = Math.max(1, Math.min(DRAW_MAX_WINNERS, parseInt($('vCount').value, 10) || 1));
    if (!/^[0-9a-f]{32,64}$/.test(seed)) { out.textContent = 'The seed must be 32 to 64 hex characters.'; return Promise.resolve(null); }
    if (!users.length) { out.textContent = 'Paste the entry list first (one name per line).'; return Promise.resolve(null); }
    if (new Set(users).size !== users.length) { out.textContent = 'The list has the same name twice; a ChatQ list never does.'; return Promise.resolve(null); }
    out.textContent = 'Checking...';
    const expect = out._expect || null;
    return Core.drawWinners(seed, users, Math.min(count, users.length), sha256Hex).then(function (res) {
      out.textContent = '';
      out.appendChild(el('div', '', 'List hash: ' + res.listHash + ' (' + users.length + ' names)'));
      out.appendChild(el('div', '', 'Winner' + (res.winners.length > 1 ? 's' : '') + ': ' + res.winners.map(function (w) { return w.key + ' (index ' + w.index + ')'; }).join(', ')));
      let verdict = null;
      if (expect && expect.seed === seed) {
        const same = expect.listHash === res.listHash && JSON.stringify(expect.winners.map(function (w) { return w.key; })) === JSON.stringify(res.winners.map(function (w) { return w.key; }));
        verdict = el('div', 'verdict ' + (same ? 'ok' : 'bad'), same ? 'MATCH: same list hash and winners as the draw from ' + fmtTime(expect.at) + '.' : 'DIFFERENT from the draw from ' + fmtTime(expect.at) + ' (check the list and the winner count).');
        out.appendChild(verdict);
      }
      return { listHash: res.listHash, winners: res.winners.map(function (w) { return w.key; }), match: verdict ? /^MATCH/.test(verdict.textContent) : null };
    }, function (e) { out.textContent = e.message; return null; });
  }

  function renderDraws() {
    const rec = latestDraw();
    const box = $('drawResult');
    box.hidden = !rec;
    box.textContent = '';
    if (rec) {
      box.appendChild(el('div', 'hint', 'Last draw' + (multi() ? ' in ' + laneName(rec.lane) : '') + ', ' + fmtTime(rec.at) + (rec.by ? ' (' + rec.by + ')' : '')));
      box.appendChild(el('div', 'win', (rec.winners.length > 1 ? 'Winners: ' : 'Winner: ') + rec.winners.map(function (w) { return w.user; }).join(', ')));
      const dl = el('dl');
      const row = function (k, v, mono) { dl.appendChild(el('dt', '', k)); dl.appendChild(el('dd', mono ? 'mono' : '', v)); };
      row('Picked', rec.winners.map(function (w) { return 'index ' + w.index + ' = ' + w.key; }).join(', '));
      row('Seed', rec.seed, true);
      row('List hash', rec.listHash, true);
      row('Entries', rec.size + (rec.manual ? ' (' + rec.manual + ' added by hand)' : '') + (rec.exclude ? ', previous winners excluded' : ''));
      box.appendChild(dl);
      const vb = el('button', 'btn small', 'Verify this draw'); vb.type = 'button'; vb.dataset.verify = rec.id;
      box.appendChild(vb);
    }
    const bv = bannerVisible(Date.now());
    const bb = $('bannerBtn');
    bb.hidden = !S.draws.banner;
    bb.textContent = bv ? 'Hide banner' : 'Show banner';
    bb.dataset.show = bv ? '0' : '1';
    $('drawCountBadge').textContent = String(S.draws.draws.length);
    const list = $('drawList');
    list.textContent = '';
    S.draws.draws.slice().reverse().forEach(function (d) {
      const li = el('li');
      li.appendChild(el('span', 'hw', d.winners.map(function (w) { return w.user; }).join(', ')));
      li.appendChild(el('span', 'hm', (multi() ? laneName(d.lane) + ', ' : '') + fmtTime(d.at) + ', ' + d.size + ' entries, seed ' + d.seed.slice(0, 8) + (d.users ? '' : ', list not stored')));
      const b = el('button', 'btn small', 'Verify'); b.type = 'button'; b.dataset.verify = d.id;
      b.setAttribute('aria-label', 'Verify the draw from ' + fmtTime(d.at));
      li.appendChild(b);
      list.appendChild(li);
    });
    const busy = drawBusy;
    $('drawBtn').disabled = busy;
    $('drawHeading').textContent = multi() ? 'Giveaway draw: ' + curLane().name : 'Giveaway draw';
    $('drawBtn').textContent = busy ? 'Drawing...' : S.settings.drawCount > 1 ? 'Draw ' + S.settings.drawCount + ' winners' : 'Draw winner';
  }

  function renderModlog() {
    const st = S.settings;
    const lines = S.modlog.lines;
    $('modBox').hidden = !st.modCommands && !lines.length;
    $('modHint').textContent = st.modCommands ? 'Mod commands ON: !next !clear (twice) !open !close !draw, from badges broadcaster/moderator only. Log:' : 'Mod commands are off. Recent log:';
    const ol = $('modLog'); ol.textContent = '';
    lines.slice().reverse().forEach(function (l) { ol.appendChild(el('li', '', new Date(l.at).toLocaleTimeString() + '  ' + l.text)); });
  }

  function renderDiag() {
    const n = $('diagShape');
    if (!S.diag) { n.textContent = 'No chat message seen yet.'; return; }
    n.textContent = 'sender = ' + S.diag.shape + ' | badges read: ' + (S.diag.badges.length ? S.diag.badges.join(', ') : '(none)');
  }

  let selLane = '';               // which lane this page's queue panel shows (a view choice, per page)
  function curLane() { return laneById(selLane) || defLane(); }
  function ytLanes() { return lanes().filter(function (l) { return l.type === 'youtube'; }); }
  function setTextIf(n, t) { if (n.textContent !== t) n.textContent = t; }

  function renderTabs() {
    const box = $('laneTabs');
    box.hidden = !multi();
    const map = box._map || (box._map = new Map());
    const cur = curLane().id;
    lanes().forEach(function (l, i) {
      let b = map.get(l.id);
      if (!b) { b = el('button', 'btn small'); b.type = 'button'; b.dataset.lane = l.id; b.setAttribute('role', 'tab'); map.set(l.id, b); }
      setTextIf(b, l.name + ' (' + Core.openEntries(Q(l.id)).length + ')' + (l.open ? '' : ' - closed'));
      b.setAttribute('aria-selected', String(l.id === cur));
      if (box.children[i] !== b) box.insertBefore(b, box.children[i] || null);
    });
    map.forEach(function (b, id) { if (!laneById(id)) { map.delete(id); b.remove(); } });
  }

  const LANE_FIELDS = {
    text: [['name', 'Name (shown on the overlay)', 'text'], ['command', 'Chat command', 'text'], ['maxEntries', 'Max people in queue', 'number'],
      ['textMode', 'Keep what viewers type (off = names only)', 'check'], ['overlay', 'Show in the all-lanes overlay', 'check'], ['open', 'Open (accepting joins)', 'check']],
    songs: [['name', 'Name (shown on the overlay)', 'text'], ['command', 'Chat command', 'text'], ['maxEntries', 'Max songs in the queue', 'number'],
      ['perViewer', 'Active requests per viewer', 'number'], ['cooldownSecs', 'Cooldown between one viewer\'s requests, seconds (0 = none)', 'number'],
      ['overlay', 'Show in the all-lanes overlay', 'check'], ['open', 'Open (accepting requests)', 'check']],
    spotify: [['name', 'Name (shown on the overlay)', 'text'], ['command', 'Chat command', 'text'], ['maxEntries', 'Max tracks in the queue', 'number'],
      ['perViewer', 'Active requests per viewer', 'number'], ['cooldownSecs', 'Cooldown between one viewer\'s requests, seconds (0 = none)', 'number'],
      ['playInOverlay', 'Play in the OBS overlay', 'check'], ['overlay', 'Show in the all-lanes overlay', 'check'], ['open', 'Open (accepting requests)', 'check']],
    youtube: [['name', 'Name (shown on the overlay)', 'text'], ['command', 'Chat command', 'text'], ['maxEntries', 'Max videos in the queue', 'number'],
      ['perViewer', 'Videos per viewer at a time', 'number'], ['maxPlayMins', 'Max play time per video, minutes (0 = no limit)', 'number'],
      ['playInOverlay', 'Play in the OBS overlay (audio goes through OBS)', 'check'],
      ['overlay', 'Show in the all-lanes overlay', 'check'], ['open', 'Open (accepting requests)', 'check']]
  };
  LANE_FIELDS.soundcloud = LANE_FIELDS.spotify; LANE_FIELDS.jamendo = LANE_FIELDS.spotify;
  const MUSIC_LABEL = { spotify: 'Spotify', soundcloud: 'SoundCloud', jamendo: 'Jamendo' };
  const MUSIC_NOTE = {
    spotify: 'Viewers type the command and a Spotify track id or open.spotify.com/track link. After you approve a request, Spotify\'s own embedded player appears. FULL songs only play if you are logged into Spotify with Premium in the same browser or OBS source; otherwise Spotify plays 30-second previews. No API key. Copyright: these are other people\'s recordings; the risk of playing them on stream is yours.',
    soundcloud: 'Viewers type the command and a soundcloud.com track link, or the short form artist/track (chat link filters often block links). After you approve, SoundCloud\'s own widget plays it. No API key. Copyright: these are other people\'s recordings; the risk of playing them on stream is yours. Some tracks block embedding.',
    jamendo: 'STREAM-SAFE lane. Viewers type the command and search words; ChatQ looks them up on Jamendo with YOUR free client_id (Settings) and queues the top result; after you approve it plays Jamendo\'s audio stream. Jamendo\'s free streaming is for personal use: to play it to an audience you need a Jamendo Licensing plan that covers streaming (https://licensing.jamendo.com/en/legal/termsofuse). Check the track\'s license.'
  };
  function buildLaneEditor(l) {
    const ed = el('div', 'laneed'); ed.dataset.lane = l.id;
    ed.appendChild(el('h4', '', Core.isMusic(l.type) ? MUSIC_LABEL[l.type] + ' lane (needs your approval)' : l.type === 'youtube' ? 'YouTube lane' : l.type === 'songs' ? 'Song request lane' : 'Text lane'));
    const grid = el('div', 'grid');
    LANE_FIELDS[l.type].forEach(function (f) {
      const box = el('div', f[2] === 'check' ? 'field check' : 'field');
      const id = 'lane_' + l.id + '_' + f[0];
      const inp = el('input'); inp.id = id; inp.dataset.f = f[0];
      if (f[2] === 'check') inp.type = 'checkbox'; else if (f[2] === 'number') { inp.type = 'number'; inp.inputMode = 'numeric'; } else { inp.type = 'text'; inp.maxLength = f[0] === 'command' ? 25 : 24; inp.spellcheck = false; }
      const lab = el('label', '', f[1]); lab.htmlFor = id;
      if (f[2] === 'check') { box.appendChild(inp); box.appendChild(lab); } else { box.appendChild(lab); box.appendChild(inp); }
      grid.appendChild(box);
    });
    ed.appendChild(grid);
    if (Core.isMusic(l.type)) ed.appendChild(el('p', 'safety', MUSIC_NOTE[l.type]));
    if (l.type === 'songs') ed.appendChild(el('p', 'safety', 'Viewers type ' + l.command + ' artist - title. Nothing plays by itself: you play the song and press Done. If the text is a YouTube video code it shows the thumbnail (or goes to your YouTube lane, where you can hold it for approval). You are responsible for what you play on stream (copyright).'));
    if (l.type === 'youtube') ed.appendChild(el('p', 'safety', 'Viewers send the videos; you are responsible for what plays on your stream. Every request waits for your Approve (or Approve all) before it plays or appears on stream. Viewers type ' + l.command + ' and the 11-character code from the video\'s address.'));
    const del = el('button', 'btn small danger', 'Delete lane'); del.type = 'button'; del.id = 'laneDel_' + l.id; del.dataset.del = l.id;
    const err = el('span', 'err'); err.setAttribute('aria-live', 'polite');
    const tb = el('div', 'toolbar'); tb.style.marginTop = '8px'; tb.appendChild(del); tb.appendChild(err);
    ed.appendChild(tb);
    return ed;
  }
  function renderLaneEditors() {
    const box = $('laneEditors');
    setTextIf($('laneCount'), String(lanes().length));
    const map = box._map || (box._map = new Map());
    lanes().forEach(function (l, i) {
      let ed = map.get(l.id);
      if (!ed) { ed = buildLaneEditor(l); map.set(l.id, ed); }
      ed.querySelectorAll('input[data-f]').forEach(function (inp) {
        const v = l[inp.dataset.f];
        if (inp.type === 'checkbox') inp.checked = !!v; else if (document.activeElement !== inp) inp.value = String(v);
      });
      ed.querySelector('[data-del]').hidden = lanes().length < 2;
      if (box.children[i] !== ed) box.insertBefore(ed, box.children[i] || null);
    });
    map.forEach(function (ed, id) { if (!laneById(id)) { map.delete(id); ed.remove(); } });
  }

  function renderAdmin() {
    const st = S.settings, lane = curLane(), q = Q(lane.id);
    const yt = lane.type === 'youtube';
    const open = Core.openEntries(q), done = Core.doneEntries(q).slice().reverse();
    const connected = role === 'remote' ? S.remoteConnected : !!(source && source.target);
    const ci = $('channelInput');
    if (document.activeElement !== ci) ci.value = st.channel;
    const typed = Core.normalizeSlug(ci.value);
    $('connectBtn').textContent = connected && (!typed || typed === st.channel) ? 'Disconnect' : 'Connect';
    const ot = $('openToggle');
    ot.setAttribute('aria-pressed', String(lane.open));
    ot.textContent = (multi() ? lane.name : 'Queue') + (lane.open ? ' OPEN' : ' CLOSED');
    ot.title = lane.open ? 'Click to close the queue (new joins are ignored)' : 'Click to open the queue';
    $('queueHeading').firstChild.textContent = (multi() ? lane.name : 'Queue') + ' ';
    $('openCount').textContent = String(open.length);
    $('doneCount').textContent = String(done.length);
    $('emptyMsg').hidden = open.length > 0;
    $('emptyMsg').textContent = yt ? 'No videos queued yet.' : 'No one in the queue yet.';
    const heldN = open.filter(function (e) { return e.held; }).length;
    $('cmdHint').textContent = yt
      ? (lane.open ? 'Open. ' : 'Closed: new requests are ignored. ') + 'Viewers type ' + lane.command + ' and the 11-character code from the video\'s address (or paste the link). ' +
        lane.perViewer + ' per viewer, up to ' + lane.maxEntries + ' in the queue.' + ' Every video waits for your approval before it plays or shows on stream (' + heldN + ' waiting).'
      : Core.isMusic(lane.type)
        ? (lane.open ? 'Open. ' : 'Closed: new requests are ignored. ') + 'Viewers type ' + lane.command + (lane.type === 'jamendo' ? ' and search words' : lane.type === 'spotify' ? ' and a Spotify track id or link' : ' and a SoundCloud link or artist/track') +
          '. Every request waits for your Approve (' + heldN + ' waiting); nothing is embedded or played before that.'
      : lane.type === 'songs'
        ? (lane.open ? 'Open. ' : 'Closed: new requests are ignored. ') + 'Viewers type ' + lane.command + ' artist - title. ' + lane.perViewer + ' active request' + (lane.perViewer === 1 ? '' : 's') +
          ' per viewer, ' + (lane.cooldownSecs ? lane.cooldownSecs + ' s cooldown' : 'no cooldown') + '. Play the song, then press Done.'
      : (lane.open ? 'Open. ' : 'Closed: new joins are ignored. ') + 'Viewers type ' + lane.command +
        (lane.textMode ? ' plus anything (or just ' + lane.command + ')' : '') + ' in chat to join. One spot per viewer.';
    $('cmdShow2').textContent = lane.command;
    $('addText').placeholder = yt ? 'Video id or link' : lane.type === 'songs' ? 'artist - title' : lane.type === 'spotify' ? 'Spotify track id or link' : lane.type === 'soundcloud' ? 'artist/track or link' : lane.type === 'jamendo' ? '(type chat requests; adding by hand is not supported)' : 'Text (optional)';
    $('emptyMsg').textContent = yt ? 'No videos queued yet.' : lane.type === 'songs' ? 'No song requests yet.' : 'No one in the queue yet.';
    renderTabs();
    renderKeyed($('list'), open, buildRow, function (li, e, i) { updateRow(li, e, i, false); }, false);
    renderKeyed($('doneList'), done, buildRow, function (li, e, i) { updateRow(li, e, i, true); }, false);
    // settings (don't clobber a field the user is typing in)
    const fields = { setRows: String(st.overlayCount), setTheme: st.theme, setRoom: st.roomId, setKey: st.key,
      setKeyUrl: st.keyUrl, setDrawCount: String(st.drawCount), setBannerSecs: String(st.bannerSecs), setNowCmd: st.nowCmd, setNowSecs: String(st.nowSecs), setJamId: st.jamendoId };
    Object.keys(fields).forEach(function (id) { const n = $(id); if (document.activeElement !== n) n.value = fields[id]; });
    $('setMod').checked = st.modCommands;
    $('setDrawExclude').checked = st.drawExclude;
    // the "Overlay shows" choice
    const sel = $('ovLaneSel');
    $('ovLaneBox').hidden = !multi();
    if (!laneById(ovPick)) ovPick = '';
    const opts = [['', 'All lanes']].concat(lanes().map(function (l) { return [l.id, l.name]; }));
    if (sel.options.length !== opts.length || opts.some(function (o, i) { return sel.options[i].value !== o[0] || sel.options[i].textContent !== o[1]; })) {
      sel.textContent = '';
      opts.forEach(function (o) { const op = el('option', '', o[1]); op.value = o[0]; sel.appendChild(op); });
    }
    sel.value = ovPick;
    $('overlayUrl').value = overlayUrl();
    $('remoteUrl').value = remoteUrl();
    $('nowUrl').value = nowUrl();
    renderLaneEditors(); renderYtPanels();
    renderDraws(); renderModlog(); renderDiag(); renderRelay();
    renderStatus(); renderNotices();
  }

  const REPLY_WHY = {
    no_relay: 'Set a relay URL and sign in with Kick to use replies.',
    reload: 'Reload this page so its security policy allows the relay URL.',
    signedout: 'Sign in with Kick first.',
    missing_scope: 'Your Kick sign-in does not allow sending yet: click "Allow replies".',
    not_allowed: 'Click "Allow replies" to let ChatQ send.',
    relay_send_disabled: 'The relay operator has sending turned off (SEND_ENABLED), so replies are not possible with this relay.',
    relay_unreachable: 'The relay cannot be reached right now.',
    direct_mode: 'This relay runs in direct mode; ChatQ replies need a relay in proxy mode.'
  };
  function renderRelay() {
    const st = S.settings, ri = S.relay || {};
    const remote = role === 'remote';
    $('setSource').value = st.chatSource;
    const ru = $('setRelayUrl'); if (document.activeElement !== ru) ru.value = st.relayUrl;
    $('relayStateBadge').textContent = ri.signedIn ? (ri.connected ? 'connected' : 'signed in') : st.chatSource === 'relay' ? 'not signed in' : 'off';
    $('relayWho').textContent = ri.signedIn ? 'Signed in as ' + (ri.name || ri.slug || '?') + (ri.slug ? ' (kick.com/' + ri.slug + ')' : '') + '.' : remote ? 'Sign in from the main ChatQ page in this browser.' : 'Not signed in.';
    $('signInBtn').hidden = remote || !!ri.signedIn;
    $('signInBtn').disabled = !st.relayUrl;
    $('signOutBtn').hidden = remote || !ri.signedIn;
    const why = ri.canSend ? '' : (REPLY_WHY[ri.reason] || 'Replies are not available right now.');
    $('allowRepliesBtn').hidden = remote || !(ri.signedIn && (ri.reason === 'missing_scope' || ri.reason === 'not_allowed'));
    const box = $('setReplies');
    box.checked = st.replies;
    box.disabled = !st.replies && !ri.canSend; // can always be switched OFF
    const active = remote ? !!S.remoteRepliesActive : repliesEffective();
    $('replyWhy').textContent = st.replies && !active ? 'Replies are switched on but NOT active: ' + (why || 'connect with Kick sign-in first.') : why;
    const tpl = st.replyTpl || R.DEFAULT_TEMPLATES;
    document.querySelectorAll('[data-tpl]').forEach(function (n) { if (document.activeElement !== n) n.value = tpl[n.dataset.tpl] || ''; });
    $('setReplyClosed').checked = st.replyClosed;
    // the big indicator
    const banner = $('replyBanner');
    banner.hidden = !st.replies;
    banner.classList.toggle('inactive', !active);
    $('replyBannerLabel').textContent = active ? 'REPLIES ON' : 'REPLIES SWITCHED ON, NOT ACTIVE';
    $('replyBannerText').textContent = active ? 'ChatQ is posting in your Kick chat as ' + (ri.name || ri.slug || 'you') + '.' : (why || 'Connect with Kick sign-in to start replying.');
    const ol = $('replyLog'); ol.textContent = '';
    S.replyLog.slice().reverse().forEach(function (l) { ol.appendChild(el('li', '', new Date(l.at).toLocaleTimeString() + '  ' + l.kind + ': ' + l.text.replace(new RegExp(R.MARKER, 'g'), ''))); });
    $('footRole').textContent = role === 'remote' ? $('footRole').textContent : active
      ? 'ChatQ only listens while this page or the OBS overlay is open. Reply in chat is ON: it posts in your chat.'
      : 'ChatQ only listens while this page or the OBS overlay is open. It never posts in chat unless you sign in and turn on Reply in chat.';
  }

  const ovSecs = new Map();     // laneId -> overlay section nodes (kept: the player lives inside, so it is never rebuilt)
  function overlayLanes() {
    const want = P.get('lane');
    if (want) { const l = laneById(want); return l ? [l] : []; }
    return lanes().filter(function (l) { return l.overlay !== false; });
  }
  function buildOvLane(l) {
    const n = { sec: el('div', 'ov-lane') };
    n.sec.dataset.lane = l.id;
    const head = el('div', 'ov-head');
    n.title = el('span', 'ov-title'); n.state = el('span', 'ov-state', 'OPEN'); n.hint = el('span', 'ov-hint');
    head.appendChild(n.title); head.appendChild(n.state); head.appendChild(n.hint);
    n.sec.appendChild(head);
    n.pl = el('div', 'ov-player'); n.pl.hidden = true;
    n.stage = el('div', 'ov-stage'); n.click = el('div', 'ov-click'); n.click.hidden = true; n.click.dataset.start = l.id;
    n.stage.appendChild(n.click);
    n.now = el('div', 'ov-now');
    n.pl.appendChild(n.stage); n.pl.appendChild(n.now);
    n.sec.appendChild(n.pl);
    n.music = el('div', 'ov-music'); n.sec.appendChild(n.music); // the Spotify / SoundCloud / Jamendo player is mounted here (syncMusic)
    n.list = el('ol', 'ov-list'); n.more = el('div', 'ov-more'); n.more.hidden = true;
    n.sec.appendChild(n.list); n.sec.appendChild(n.more);
    n.click.addEventListener('click', function () { act({ op: 'yt', lane: l.id, a: 'start' }); });
    return n;
  }
  function renderOverlay() {
    const st = S.settings;
    const rows = Core.sanitizeSettings({ overlayCount: P.get('rows') || st.overlayCount }).overlayCount;
    const ov = $('overlay');
    const shownLanes = overlayLanes();
    const box = $('ovLanes');
    shownLanes.forEach(function (l, i) {
      let n = ovSecs.get(l.id);
      if (!n) { n = buildOvLane(l); ovSecs.set(l.id, n); }
      if (box.children[i] !== n.sec) box.insertBefore(n.sec, box.children[i] || null);
      const q = Q(l.id);
      const yt = l.type === 'youtube';
      // held / unapproved requests are never drawn on the stream overlay (the admin dock still lists them)
      const open = Core.openEntries(q).filter(function (e) { return Core.isPublic(e, l.type); });
      const shown = open.slice(0, rows);
      const ps = yt ? playerStatus(l.id) : null;
      const hosting = yt && !!ctrls[l.id];
      setTextIf(n.title, i === 0 && P.get('title') && shownLanes.length === 1 ? Core.cleanText(P.get('title'), 40) : l.name);
      setTextIf(n.state, l.open ? 'OPEN' : 'CLOSED'); n.state.classList.toggle('closed', !l.open);
      setTextIf(n.hint, l.open ? 'type ' + l.command + (yt ? ' + video code' : '') + ' to join' : '');
      n.pl.hidden = !hosting;
      if (hosting) {
        n.click.hidden = !(ps && ps.needsClick);
        setTextIf(n.click, ps && ps.needsClick ? 'Click to start the player' : '');
        setTextIf(n.now, ps && ps.id ? 'Now playing: ' + ps.user + ' (' + ps.vid + ') ' + (ps.label || '') : (ps ? ps.label : ''));
      }
      renderKeyed(n.list, shown, function (e) {
        const li = el('li', 'ov-row'); li.dataset.id = e.id;
        li.appendChild(el('span', 'pos')); li.appendChild(el('span', 'user'));
        const t = el('span', 'text'); t.dir = 'auto'; li.appendChild(t);
        return li;
      }, function (li, e, k) {
        li.querySelector('.pos').textContent = String(k + 1);
        li.querySelector('.user').textContent = e.user;
        li.querySelector('.text').textContent = e.text;
        li.classList.toggle('picked', q.picked === e.id);
        li.classList.toggle('now', !!(ps && ps.id === e.id));
        setThumb(li, li.querySelector('.user'), window.__chatqImg && yt ? e.vid : '' /* viewer-chosen thumbnails only for approved items in a YouTube lane (isPublic filtered above) */, 'othumb');
      }, true);
      const more = open.length - shown.length;
      n.more.hidden = more <= 0;
      setTextIf(n.more, '+' + more + ' more');
    });
    ovSecs.forEach(function (n, id) { if (!shownLanes.some(function (l) { return l.id === id; })) { ovSecs.delete(id); if (ctrls[id]) destroyCtl(id); n.sec.remove(); } });
    ov.style.setProperty('--rows', String(Math.max(1, rows * Math.max(1, shownLanes.length)) + shownLanes.filter(function (l) { return !!ctrls[l.id]; }).length * 6));
    // Only show problems on stream, compactly; nothing when all is well.
    const bad = Object.keys(S.notices).map(function (k) { return S.notices[k]; }).filter(function (n) { return n && n.level === 'bad'; })[0];
    const missing = P.get('lane') && !shownLanes.length ? 'No lane "' + Core.cleanText(P.get('lane'), 24) + '" in this browser. Set the lane up in the controls first.' : '';
    $('ovErr').hidden = !bad && !missing;
    $('ovErr').textContent = bad ? 'ChatQ: ' + bad.text : missing ? 'ChatQ: ' + missing : '';
    // winner banner (text only; names are set with textContent like everything else)
    const bv = bannerVisible(Date.now());
    const bvOk = bv && (!P.get('lane') || bv.rec.lane === P.get('lane'));
    $('ovBanner').hidden = !bvOk;
    clearTimeout(renderOverlay._hide);
    if (bvOk) {
      const w = bv.rec.winners;
      $('ovbLabel').textContent = w.length > 1 ? 'WINNERS' : 'WINNER';
      $('ovbNames').textContent = w.slice(0, 5).map(function (x) { return x.user; }).join(', ') + (w.length > 5 ? ' +' + (w.length - 5) : '');
      const dot = ' ' + String.fromCharCode(0xB7) + ' ';
      $('ovbFp').textContent = 'seed ' + bv.rec.seed.slice(0, 8) + dot + 'list ' + bv.rec.listHash.slice(0, 8) + dot + bv.rec.size + ' entries';
      if (bv.hideAt) renderOverlay._hide = setTimeout(render, Math.max(50, bv.hideAt - Date.now() + 20));
    }
  }

  /* =====================================================================
   * MUSIC PROVIDER PLAYER (Spotify / SoundCloud embeds, Jamendo audio)
   * The player shows ONLY the first request that the streamer has APPROVED (entry.held === false). This check is made here, in the
   * player path, every time it draws, and not only when a request is created: an unapproved request can never reach an <iframe> or an
   * <audio>, whatever the saved data or the lane settings say. Embed addresses are built by core.js from validated ids only; here
   * they are assigned with the .src property (never as HTML). There is no auto-advance for the two embeds (they do not tell us when
   * a song ends): press Done. Jamendo audio does auto-advance when the track ends.
   * Where it plays: the OBS overlay (player=1 or the lane's "Play in the OBS overlay") or, on the normal page, "Play in this browser".
   * ===================================================================== */
  const mstages = new Map();   // laneId -> { box, slot, info, curId, kind, h, btn }
  function musicLocal() { const v = Store.get('musiclocal'); return v && typeof v === 'object' ? v : {}; }
  function wantMusic(l) {
    if (role === 'overlay') return overlayLanes().some(function (x) { return x.id === l.id; }) && (P.get('player') === '1' || l.playInOverlay === true);
    if (role === 'admin') return musicLocal()[l.id] === true;
    return false;
  }
  function buildMusicStage(l, chrome) {
    const m = { box: el('section', chrome ? 'panel mstage' : 'mstage'), curId: '', kind: '' };
    if (chrome) {
      m.h = el('h2', '', ''); m.h.style.cssText = 'margin:0 0 .4em;font-size:1.1rem';
      m.btn = el('button', 'btn small', 'Play in this browser'); m.btn.type = 'button';
      m.btn.addEventListener('click', function () { const v = musicLocal(); if (v[l.id]) delete v[l.id]; else v[l.id] = true; Store.set('musiclocal', v); render(); });
      m.box.appendChild(m.h); m.box.appendChild(m.btn);
    }
    m.info = el('div', 'hint'); m.slot = el('div', 'mslot');
    m.box.appendChild(m.info); m.box.appendChild(m.slot);
    return m;
  }
  function frameFor(url, h, title) {
    const f = document.createElement('iframe');
    f.src = url; f.width = '100%'; f.height = String(h); f.title = title; f.style.border = '0';
    f.setAttribute('allow', 'autoplay; encrypted-media'); f.referrerPolicy = 'strict-origin-when-cross-origin';
    return f;
  }
  function syncMusic() {
    if (role !== 'admin' && role !== 'overlay') return;
    const chrome = role === 'admin';
    const host = $('musicPlayers');
    let idx = 0;
    lanes().forEach(function (l) {
      if (!Core.isMusic(l.type)) return;
      let m = mstages.get(l.id);
      if (!m) { m = buildMusicStage(l, chrome); mstages.set(l.id, m); }
      if (chrome) { if (host.children[idx] !== m.box) host.insertBefore(m.box, host.children[idx] || null); idx++; }
      else { const n = ovSecs.get(l.id); if (!n) { m.curId = ''; m.slot.textContent = ''; return; } if (m.box.parentNode !== n.music) n.music.appendChild(m.box); }
      const playing = wantMusic(l);
      const open = Core.openEntries(Q(l.id));
      const cur = playing ? open.find(function (e) { return Core.isApproved(e) && e.prov === l.type && !!e.pid; }) || null : null; // THE approval gate (explicit approval only)
      const waiting = open.filter(function (e) { return !Core.isApproved(e); }).length;
      if (chrome) { setTextIf(m.h, 'Player: ' + l.name); setTextIf(m.btn, playing ? 'Stop playing here' : 'Play in this browser'); }
      setTextIf(m.info, cur ? 'Now playing: ' + cur.user + ' - ' + cur.text
        : !chrome ? '' : !playing ? 'Not playing in this browser. Use the button, or turn on "Play in the OBS overlay" for this lane and use an overlay URL with player=1.'
        : waiting ? waiting + ' request' + (waiting === 1 ? '' : 's') + ' waiting for your approval (press Approve in the list).' : 'Nothing approved yet.');
      const key = cur ? cur.id : '';
      if (key === m.curId) return;
      m.curId = key; m.slot.textContent = '';
      if (!cur) return;
      if (cur.prov === 'spotify') { const u = Core.spotifyEmbedUrl(cur.pid); if (u) m.slot.appendChild(frameFor(u, 152, 'Spotify player')); }
      else if (cur.prov === 'soundcloud') { const u = Core.soundcloudEmbedUrl(cur.pid); if (u) m.slot.appendChild(frameFor(u, 166, 'SoundCloud player')); }
      else if (cur.prov === 'jamendo') {
        const u = Core.jamendoAudioUrl(cur.audio);
        if (u) {
          const au = document.createElement('audio');
          au.controls = true; au.preload = 'auto'; au.style.width = '100%';
          const id = cur.id;
          au.addEventListener('ended', function () { mutate(function () { Core.markDone(Q(l.id), id, Date.now()); }); });
          au.addEventListener('error', function () { mutate(function () { Core.markDone(Q(l.id), id, Date.now(), 1); }); });
          au.src = u;
          m.slot.appendChild(au);
          const p = au.play(); if (p && typeof p.catch === 'function') p.catch(function () { setTextIf(m.info, 'Press play: this browser blocks sound until you click.'); });
        }
      }
    });
    mstages.forEach(function (m, id) { const l = laneById(id); if (!l || !Core.isMusic(l.type)) { mstages.delete(id); m.box.remove(); } });
  }

  /* =====================================================================
   * NOW PLAYING CARD (OBS Browser Source: ?view=nowplaying)
   * Shows the first open entry of ONE lane as "now playing" and the next 3 as "up next". Nothing here is special:
   * it reads the same saved queue as every other page, so when you press Done in the OBS dock the card moves on.
   * Every viewer-written string goes in with textContent (via el() / setTextIf), never innerHTML.
   * URL options: lane=<id>  pop=1 (hidden until someone types the !song command)  idle=hide (hide when the queue is empty)
   * ===================================================================== */
  const NEXT_UP = 3;
  let popUntil = 0, popTimer = null;
  function nowLane() {
    const want = P.get('lane');
    return (want && laneById(want)) || lanes().find(function (l) { return l.type === 'songs'; }) || lanes().find(function (l) { return l.type === 'youtube'; }) || defLane();
  }
  // "!song" lands here (only on the Now Playing page): show the card for nowSecs seconds, then hide again if pop=1.
  function popNowCard() {
    const now = Date.now();
    if (now < popUntil - (S.settings.nowSecs * 1000 - 2000)) return; // at most one pop every 2 seconds (chat spam guard)
    popUntil = now + S.settings.nowSecs * 1000;
    const card = $('npCard');
    card.classList.remove('pulse'); void card.offsetWidth; card.classList.add('pulse'); // restart the little "pop" animation
    clearTimeout(popTimer); popTimer = setTimeout(render, S.settings.nowSecs * 1000 + 50);
    render();
  }
  // The title/artist line for an entry. A video-id request has no title (we never look titles up: no API), so show the id.
  function songLines(e) {
    if (e.vid && e.text === e.vid) return { title: 'YouTube video ' + e.vid, artist: '' };
    if (e.prov === 'spotify') return { title: 'Spotify track', artist: '' }; // no title lookup (no API): the embed itself shows the song
    if (e.prov === 'soundcloud' && e.pid) { const pp = e.pid.split('/'); return { title: pp[1].replace(/[-_]+/g, ' '), artist: pp[0].replace(/[-_]+/g, ' ') }; }
    const sp = Core.splitSong(e.text);
    return { title: sp.title || '(no title)', artist: sp.artist };
  }
  function buildNpRow(e) {
    const li = el('li', 'np-row'); li.dataset.id = e.id;
    li.appendChild(el('span', 'np-pos'));
    const txt = el('span', 'np-rtext'); txt.appendChild(el('span', 'np-rtitle')); txt.appendChild(el('span', 'np-rby'));
    li.appendChild(txt);
    return li;
  }
  function renderNowPlaying() {
    const l = nowLane();
    const open = Core.openEntries(Q(l.id)).filter(function (e) { return Core.isPublic(e, l.type); }); // a held (not yet approved) request is never shown
    const cur = open[0] || null;
    const pop = P.get('pop') === '1';
    const popping = Date.now() < popUntil;
    const hide = (pop && !popping) || (P.get('idle') === 'hide' && !cur);
    const card = $('npCard');
    card.classList.toggle('shown', !hide);
    const ln = cur ? songLines(cur) : null;
    setTextIf($('npTitle'), cur ? ln.title : 'Nothing queued yet');
    setTextIf($('npArtist'), cur ? ln.artist : '');
    $('npArtist').hidden = !cur || !ln.artist;
    setTextIf($('npBy'), cur ? 'requested by ' + cur.user : l.open ? 'type ' + l.command + ' artist - title' : 'requests are closed');
    // when the song changes, play the slide-in animation once
    if ((cur ? cur.id : '') !== renderNowPlaying._cur) {
      renderNowPlaying._cur = cur ? cur.id : '';
      card.classList.remove('swap'); void card.offsetWidth; card.classList.add('swap');
    }
    const art = $('npArt');
    const vid = cur && l.type === 'youtube' && window.__chatqImg ? cur.vid : ''; // song-lane items: text only, never a viewer-chosen thumbnail
    const img = art.querySelector('img');
    if (!vid && img) img.remove();
    else if (vid && (!img || img.dataset.vid !== vid)) { if (img) img.remove(); art.appendChild(thumbNode(vid, 'np-thumb')); }
    art.classList.toggle('has-thumb', !!vid);
    const next = open.slice(1, 1 + NEXT_UP);
    $('npNextHead').hidden = !next.length;
    renderKeyed($('npNext'), next, buildNpRow, function (li, e, k) {
      const x = songLines(e);
      setTextIf(li.querySelector('.np-pos'), String(k + 1));
      setTextIf(li.querySelector('.np-rtitle'), x.artist ? x.artist + ' - ' + x.title : x.title);
      setTextIf(li.querySelector('.np-rby'), e.user);
    }, true);
    const bad = Object.keys(S.notices).map(function (k) { return S.notices[k]; }).filter(function (n) { return n && n.level === 'bad'; })[0];
    $('npErr').hidden = !bad; setTextIf($('npErr'), bad ? 'ChatQ: ' + bad.text : '');
  }

  /* =====================================================================
   * YOUTUBE PLAYER (keyless). The state machine is ChatQYouTube.createPlayQueue (youtube.js); this is the glue:
   *  - the YouTube IFrame API script is loaded from https://www.youtube.com/iframe_api, only if the page policy allows it;
   *  - the player is an <iframe> on https://www.youtube-nocookie.com/embed/<id> that THIS code creates once per lane and
   *    keeps mounted: list renders, settings saves, chat reconnects and storage events never touch it. It is only
   *    told to load/pause/play/stop by the state machine, on explicit actions (see youtube.js);
   *  - one player per browser: an overlay beats an admin page (YTM.chooseLeader); the others act as remotes.
   * ===================================================================== */
  const ctrls = {};        // laneId -> play-queue controller (only on the page that hosts that player)
  const adapters = {};     // laneId -> player adapter
  const bootAt = Date.now();
  const YtApi = { state: 'idle', cbs: [], why: '' };
  function ytApiDone(ok, why) {
    YtApi.state = ok ? 'ready' : 'failed'; YtApi.why = why || '';
    const cbs = YtApi.cbs.splice(0);
    cbs.forEach(function (cb) { try { cb(ok, why); } catch (e) { console.error(e); } });
  }
  function ytApiLoad(cb) {
    if (window.YT && typeof window.YT.Player === 'function') { cb(true); return; }
    if (YtApi.state === 'failed') { cb(false, YtApi.why); return; }
    YtApi.cbs.push(cb);
    if (YtApi.state === 'loading') return;
    if (!window.__chatqYt) { ytApiDone(false, 'This page\'s security policy does not allow the YouTube player. Reload the page.'); return; }
    YtApi.state = 'loading';
    window.onYouTubeIframeAPIReady = function () { ytApiDone(true); };
    const sc = document.createElement('script');
    sc.async = true; sc.src = 'https://www.youtube.com/iframe_api';
    sc.onerror = function () { ytApiDone(false, 'The YouTube player script could not be loaded (offline or blocked).'); };
    document.head.appendChild(sc);
    setTimeout(function () { if (YtApi.state === 'loading') ytApiDone(false, 'The YouTube player script did not load in time.'); }, YT_API_TIMEOUT_MS);
  }
  // Wraps one lane's player. Creates its <iframe> on first load and never replaces it; later videos go through
  // loadVideoById / cueVideoById on the same frame.
  function createYtAdapter(mount, h) {
    let frame = null, pl = null, ready = false, want = null, vol = 100, dead = false, lastT = 0, initialVid = '';
    function embedSrc(vid, o) {
      const q = new URLSearchParams({ enablejsapi: '1', autoplay: o.autoplay ? '1' : '0', playsinline: '1', rel: '0' });
      if (o.start > 0) q.set('start', String(Math.floor(o.start)));
      if (/^https?:$/.test(location.protocol)) q.set('origin', location.origin);
      return 'https://www.youtube-nocookie.com/embed/' + vid + '?' + q.toString();
    }
    function apply() {
      if (!ready || !pl || !want || want.done) return;
      want.done = true;
      const arg = { videoId: want.vid, startSeconds: want.o.start || 0 };
      try { if (want.o.autoplay) pl.loadVideoById(arg); else pl.cueVideoById(arg); } catch (e) { console.error(e); }
    }
    function ensureFrame(vid, o) {
      frame = document.createElement('iframe');
      frame.className = 'ytframe'; frame.title = 'YouTube video player';
      frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
      frame.setAttribute('allowfullscreen', '');
      frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin'); // YouTube refuses embeds that send no referrer
      initialVid = vid;
      frame.src = embedSrc(vid, o);
      mount.insertBefore(frame, mount.firstChild);
      ytApiLoad(function (ok, why) {
        if (dead) return;
        if (!ok) { h.unavailable(why); return; }
        try {
          pl = new window.YT.Player(frame, { events: {
            onReady: function () { ready = true; try { pl.setVolume(vol); } catch (e) { /* ignore */ } if (want && want.vid !== initialVid) { want.done = false; } apply(); },
            onStateChange: function (e) { h.state(e.data); },
            onError: function (e) { h.error(e.data); }
          } });
        } catch (e) { h.unavailable('The YouTube player could not start.'); }
      });
    }
    return {
      load: function (vid, o) {
        want = { vid: vid, o: o, done: false };
        if (!frame) { ensureFrame(vid, o); want.done = true; return; }
        apply();
      },
      play: function () { if (ready && pl) { try { pl.playVideo(); } catch (e) { /* ignore */ } } },
      pause: function () { if (ready && pl) { try { pl.pauseVideo(); } catch (e) { /* ignore */ } } },
      stop: function () { if (ready && pl) { try { pl.stopVideo(); } catch (e) { /* ignore */ } } },
      time: function () { if (ready && pl) { try { const t = pl.getCurrentTime(); if (Number.isFinite(t)) lastT = t; } catch (e) { /* ignore */ } } return lastT; },
      setVolume: function (v) { vol = v; if (ready && pl) { try { pl.setVolume(v); } catch (e) { /* ignore */ } } },
      destroy: function () { dead = true; try { if (pl && pl.destroy) pl.destroy(); } catch (e) { /* ignore */ } if (frame && frame.parentNode) frame.parentNode.removeChild(frame); frame = null; pl = null; ready = false; },
      get frame() { return frame; }
    };
  }
  function ytLocal() { const v = Store.get('ytlocal'); return v && typeof v === 'object' ? v : {}; }
  function setYtLocal(id, on) { const v = ytLocal(); if (on) v[id] = true; else delete v[id]; Store.set('ytlocal', v); }
  function savePlay(laneId, p) {
    const cur = Core.sanitizePlaystate(Store.read('playstate'));
    if (p) cur.lanes[laneId] = p; else delete cur.lanes[laneId];
    Store.set('playstate', { v: SCHEMA, lanes: cur.lanes });
  }
  function wantPlayer(l) {
    if (l.type !== 'youtube') return false;
    if (role === 'overlay') return overlayLanes().some(function (x) { return x.id === l.id; }) && (P.get('player') === '1' || l.playInOverlay === true);
    if (role === 'admin') return ytLocal()[l.id] === true;
    return false;
  }
  function peersFor(laneId) {
    return Object.keys(S.peers).map(function (k) { return S.peers[k]; }).filter(function (p) { return p.lanes && p.lanes[laneId]; })
      .map(function (p) { return { hostId: p.hostId, role: p.role, lane: laneId, at: p.at }; });
  }
  function mountFor(laneId) {
    if (role === 'overlay') { const n = ovSecs.get(laneId); return n ? n.stage : null; }
    const box = ytPanels.get(laneId); return box ? box.stage : null;
  }
  function createCtl(l) {
    const mount = mountFor(l.id);
    if (!mount) return;
    let ctl = null;
    const adapter = createYtAdapter(mount, {
      state: function (c) { if (ctl) ctl.onPlayerState(c); }, error: function (c) { if (ctl) ctl.onPlayerError(c); },
      unavailable: function (m) { if (ctl) ctl.unavailable(m); }
    });
    ctl = YTM.createPlayQueue({
      player: adapter, lane: function () { return laneById(l.id) || l; }, open: function () { return Core.openEntries(Q(l.id)); }, now: Date.now,
      markDone: function (id, err) { mutate(function () { Core.markDone(Q(l.id), id, Date.now(), err); }); },
      remove: function (id) { mutate(function () { Core.removeEntry(Q(l.id), id); }); },
      markStarted: function (id) { mutate(function () { Core.markStarted(Q(l.id), id); }); },
      persist: function (p) { savePlay(l.id, p); },
      onChange: function () { announce(); render(); },
      autoplay: role === 'overlay' // OBS browser sources may autoplay; a normal tab needs one click
    });
    ctrls[l.id] = ctl; adapters[l.id] = adapter;
    ctl.restore(S.playstate.lanes[l.id]);
    ctl.setVolume(l.volume);
    ctl.sync();
    announce(); render();
  }
  function destroyCtl(id) {
    if (adapters[id]) adapters[id].destroy();
    delete ctrls[id]; delete adapters[id];
    announce(); render();
  }
  function dropPlay(id) { if (ctrls[id]) destroyCtl(id); savePlay(id, null); setYtLocal(id, false); }
  function ensurePlayers() {
    if (!isHost) return;
    const t = Date.now();
    lanes().forEach(function (l) {
      let want = wantPlayer(l);
      if (want && !ctrls[l.id] && role === 'admin' && t - bootAt < YT_SETTLE_MS) { setTimeout(render, YT_SETTLE_MS - (t - bootAt) + 50); want = false; } // let an overlay player announce itself first
      if (want) want = YTM.chooseLeader({ hostId: hostId, role: role }, peersFor(l.id), t);
      if (want && !ctrls[l.id]) createCtl(l);
      else if (!want && ctrls[l.id]) destroyCtl(l.id);
    });
    Object.keys(ctrls).forEach(function (id) { if (!laneById(id)) destroyCtl(id); });
  }
  function syncPlayers() { Object.keys(ctrls).forEach(function (id) { ctrls[id].sync(); }); }
  function announce() {
    const ids = Object.keys(ctrls);
    if (!ids.length || !bc) return;
    const out = {};
    ids.forEach(function (id) { out[id] = ctrls[id].status(); });
    try { bc.postMessage({ t: 'pstate', hostId: hostId, role: role, lanes: out }); } catch (e) { /* ignore */ }
  }
  const PHASES = ['idle', 'held', 'loading', 'playing', 'paused', 'cued', 'error', 'unavailable'];
  function gotPeer(d) {
    if (!d || typeof d.hostId !== 'string' || d.hostId.length > 20 || (d.role !== 'overlay' && d.role !== 'admin') || !d.lanes || typeof d.lanes !== 'object') return;
    const out = {};
    Object.keys(d.lanes).slice(0, Core.MAX_LANES).forEach(function (id) {
      const x = d.lanes[id];
      if (!Core.validId(id) || !x || typeof x !== 'object' || PHASES.indexOf(x.phase) === -1) return;
      out[id] = { phase: x.phase, id: typeof x.id === 'string' ? x.id.slice(0, 80) : null, vid: typeof x.vid === 'string' && /^[A-Za-z0-9_-]{11}$/.test(x.vid) ? x.vid : '',
        user: Core.cleanText(x.user, 40), pos: Number.isFinite(x.pos) ? Math.max(0, Math.floor(x.pos)) : 0, needsClick: x.needsClick === true,
        label: Core.cleanText(x.label, 80), vol: Number.isFinite(x.vol) ? Math.max(0, Math.min(100, Math.round(x.vol))) : 100, err: Number.isFinite(x.err) ? x.err : null,
        next: (Array.isArray(x.next) ? x.next : []).slice(0, 3).filter(function (n) { return n && typeof n.vid === 'string' && /^[A-Za-z0-9_-]{11}$/.test(n.vid); })
          .map(function (n) { return { id: String(n.id || '').slice(0, 80), user: Core.cleanText(n.user, 40), vid: n.vid }; }) };
    });
    S.peers[d.hostId] = { hostId: d.hostId, role: d.role, at: Date.now(), lanes: out };
    if (isHost) ensurePlayers();
    render();
  }
  // The status of a lane's player: this page's own, or the freshest announced by another page in this browser.
  function playerStatus(laneId) {
    const c = ctrls[laneId];
    if (c) return Object.assign(c.status(), { host: role });
    let best = null;
    Object.keys(S.peers).forEach(function (k) { const p = S.peers[k]; if (Date.now() - p.at <= YTM.STALE_MS && p.lanes[laneId] && (!best || p.at > best.at)) best = p; });
    return best ? Object.assign({}, best.lanes[laneId], { host: best.role }) : null;
  }
  function mmss(sec) { const m = Math.floor(sec / 60), x = sec % 60; return m + ':' + (x < 10 ? '0' : '') + x; }

  // ---- the "Now playing" panels (admin page and OBS dock). Built once per YouTube lane and only updated afterwards,
  // so the player frame inside is never recreated by a render.
  const ytPanels = new Map();
  function buildYtPanel(l) {
    const n = { box: el('section', 'panel ytbox') };
    n.box.dataset.lane = l.id;
    n.h = el('h2'); n.where = el('p', 'hint');
    n.stage = el('div', 'ytstage'); n.stage.hidden = true;
    n.msg = el('div', 'ytmsg'); n.msg.hidden = true; n.msgText = el('span'); n.msgBtn = el('button', 'btn primary', 'Click to start'); n.msgBtn.type = 'button'; n.msgBtn.dataset.yt = 'start';
    n.msg.appendChild(n.msgText); n.msg.appendChild(n.msgBtn); n.stage.appendChild(n.msg);
    n.now = el('div', 'ytnow'); n.who = el('div', 'who');
    n.now.appendChild(n.who);
    const ctl = el('div', 'ytctl');
    const mk = function (label, act2, cls) { const b = el('button', 'btn small' + (cls ? ' ' + cls : ''), label); b.type = 'button'; b.dataset.yt = act2; ctl.appendChild(b); return b; };
    n.pause = mk('Pause', 'pause'); n.skip = mk('Skip', 'skip'); n.remove = mk('Remove', 'remove', 'danger'); n.approve = mk('Approve all', 'approveAll'); n.local = mk('Play in this browser', 'local');
    const vl = el('label', 'hint', 'Volume '); n.vol = el('input'); n.vol.type = 'range'; n.vol.min = '0'; n.vol.max = '100'; n.vol.step = '5'; n.vol.setAttribute('aria-label', 'Volume'); n.vol.dataset.ytvol = l.id;
    vl.appendChild(n.vol); ctl.appendChild(vl);
    n.next = el('p', 'hint');
    [n.h, n.where, n.stage, n.now, ctl, n.next].forEach(function (x) { n.box.appendChild(x); });
    return n;
  }
  function renderYtPanels() {
    const host = $('ytPlayers');
    const yl = ytLanes();
    yl.forEach(function (l, i) {
      let n = ytPanels.get(l.id);
      if (!n) { n = buildYtPanel(l); ytPanels.set(l.id, n); }
      if (host.children[i] !== n.box) host.insertBefore(n.box, host.children[i] || null);
      const ps = playerStatus(l.id);
      const local = !!ctrls[l.id];
      const external = !local && !!ps;
      setTextIf(n.h, 'Now playing' + (multi() ? ': ' + l.name : ''));
      setTextIf(n.where, local ? 'Playing in this ' + (role === 'overlay' ? 'overlay' : 'browser tab') + '.'
        : external ? 'Playing in the ' + (ps.host === 'overlay' ? 'OBS overlay' : 'other ChatQ page') + ' (audio goes through OBS). These buttons control it.'
        : role === 'remote' ? 'No player is running. Turn on "Play in the OBS overlay" for this lane (Lanes) and use the overlay URL with player=1 as an OBS browser source.'
        : 'No player is running. Recommended: use the overlay URL below as an OBS browser source (it plays with sound and auto-advances). Or play here in this browser:');
      n.stage.hidden = !local;
      n.local.hidden = role !== 'admin' || (external && !local);
      setTextIf(n.local, local ? 'Stop playing here' : 'Play in this browser');
      const live = ps && ps.id;
      const clickNeeded = !!(ps && ps.needsClick);
      n.msg.hidden = !(local && ps && (clickNeeded || ps.phase === 'error' || ps.phase === 'unavailable'));
      setTextIf(n.msgText, ps ? ps.label : '');
      n.msgBtn.hidden = !clickNeeded;
      setTextIf(n.msgBtn, ps && ps.label ? ps.label : 'Click to start');
      n.who.textContent = '';
      if (ps && ps.vid && window.__chatqYt) { const img = thumbNode(ps.vid, 'thumb'); img.style.float = 'left'; img.style.marginRight = '10px'; n.who.appendChild(img); }
      n.who.appendChild(el('div', '', ps && ps.id ? ps.user + ' - ' + ps.vid : (ps ? ps.label : 'No player yet')));
      n.who.appendChild(el('div', 'hint', ps && ps.id ? ps.label + (ps.phase === 'playing' || ps.phase === 'paused' ? ' - ' + mmss(ps.pos) : '') : ''));
      const paused = !!(ps && (ps.phase === 'paused' || ps.needsClick));
      setTextIf(n.pause, paused ? 'Resume' : 'Pause'); n.pause.dataset.yt = paused ? 'resume' : 'pause';
      n.pause.disabled = !live; n.skip.disabled = !live; n.remove.disabled = !live;
      const held = Core.openEntries(Q(l.id)).filter(function (e) { return e.held; }).length;
      n.approve.hidden = !held; setTextIf(n.approve, 'Approve all (' + held + ')');
      if (document.activeElement !== n.vol) n.vol.value = String(ps ? ps.vol : l.volume);
      setTextIf(n.next, ps && ps.next && ps.next.length ? 'Up next: ' + ps.next.map(function (x) { return x.user + ' (' + x.vid + ')'; }).join(', ') : '');
    });
    ytPanels.forEach(function (n, id) { if (!laneById(id) || laneById(id).type !== 'youtube') { if (ctrls[id]) destroyCtl(id); ytPanels.delete(id); n.box.remove(); } });
  }
  function ytAction(laneId, a, v) {
    if (a === 'local') { setYtLocal(laneId, !ctrls[laneId]); if (ctrls[laneId]) destroyCtl(laneId); render(); return; }
    act(v == null ? { op: 'yt', lane: laneId, a: a } : { op: 'yt', lane: laneId, a: a, v: v });
  }

  let renderQueued = false;
  function render() {
    if (renderQueued) return;
    renderQueued = true;
    // microtask batching keeps rapid changes cheap
    Promise.resolve().then(function () {
      renderQueued = false;
      applyTheme();
      if (role === 'overlay') renderOverlay(); else if (role === 'nowplaying') renderNowPlaying(); else if (role === 'admin' || role === 'remote') renderAdmin();
      if (isHost) { ensurePlayers(); syncPlayers(); syncMusic(); }
    });
  }

  function wireAdmin() {
    $('connectForm').addEventListener('submit', function (e) {
      e.preventDefault();
      const typed = $('channelInput').value;
      const slug = Core.normalizeSlug(typed);
      const connected = role === 'remote' ? S.remoteConnected : !!(source && source.target);
      if (connected && (!typed.trim() || slug === S.settings.channel)) { act({ op: 'disconnect' }); return; }
      if (!typed.trim() && !S.settings.roomId) { setNotice('conn', 'bad', 'Type your Kick channel name first.'); return; }
      act({ op: 'connect', channel: typed.trim() ? typed : null });
    });
    $('channelInput').addEventListener('input', function () { render(); });
    $('openToggle').addEventListener('click', function () { act({ op: 'open', lane: curLane().id, value: !curLane().open }); });
    $('laneTabs').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-lane]'); if (!b || !laneById(b.dataset.lane)) return;
      selLane = b.dataset.lane; render();
    });
    $('pickBtn').addEventListener('click', function () {
      const id = Core.pickRandomId(Q(curLane().id), Math.random);
      if (!id) { setNotice('pick', 'info', 'Nobody to pick yet.'); setTimeout(function () { setNotice('pick', null); }, 3000); return; }
      act({ op: 'pick', lane: curLane().id, id: id, announce: true });
      const e = Q(curLane().id).entries.find(function (x) { return x.id === id; });
      if (e) { setNotice('pick', 'info', 'Picked: ' + e.user); setTimeout(function () { setNotice('pick', null); }, 5000); }
      setTimeout(function () { const li = $('list').querySelector('.picked'); if (li && li.scrollIntoView) li.scrollIntoView({ block: 'nearest' }); }, 100);
    });
    $('clearAllBtn').addEventListener('click', function (e) {
      confirmTwice(e.currentTarget, 'Clear all', 'Tap again to clear ALL', function () { act({ op: 'clearAll', lane: curLane().id }); });
    });
    $('clearDoneBtn').addEventListener('click', function (e) {
      confirmTwice(e.currentTarget, 'Clear done', 'Tap again to clear done', function () { act({ op: 'clearDone', lane: curLane().id }); });
    });
    function rowClick(e) {
      const b = e.target.closest('button[data-act]'); if (!b) return;
      const li = b.closest('li[data-id]'); if (!li) return;
      act({ op: b.dataset.act, lane: curLane().id, id: li.dataset.id });
    }
    $('list').addEventListener('click', rowClick);
    $('doneList').addEventListener('click', rowClick);
    $('addForm').addEventListener('submit', function (e) {
      e.preventDefault();
      const u = $('addUser').value.trim(); if (!u) { $('addUser').focus(); return; }
      act({ op: 'add', lane: curLane().id, user: u, text: $('addText').value, id: Core.genId() });
      $('addUser').value = ''; $('addText').value = ''; $('addUser').focus();
    });
    // lanes
    $('laneAddForm').addEventListener('submit', function (e) {
      e.preventDefault();
      const type = Core.laneType($('laneAddType').value);
      const dflt = Core.laneDefaults(type);
      const name = $('laneAddName').value.trim() || (type === 'text' ? 'Lane' : dflt.name);
      const cmd = $('laneAddCmd').value.trim() || (type === 'text' ? '' : dflt.command);
      const err = Core.checkLaneCommand(S.settings, cmd);
      $('laneAddErr').textContent = err;
      if (err || lanes().length >= Core.MAX_LANES) { if (!err) $('laneAddErr').textContent = 'At most ' + Core.MAX_LANES + ' lanes.'; return; }
      const id = Core.newLaneId();
      act({ op: 'laneAdd', spec: { id: id, name: name, command: cmd, type: type } });
      $('laneAddName').value = ''; $('laneAddCmd').value = '';
      if (role !== 'remote' && laneById(id)) selLane = id;
      render();
    });
    $('laneAddType').addEventListener('change', function () { $('laneAddCmd').placeholder = { youtube: '!yt', songs: '!sr', spotify: '!spotify', soundcloud: '!sc', jamendo: '!jam' }[$('laneAddType').value] || '!command'; });
    $('laneEditors').addEventListener('change', function (e) {
      const inp = e.target.closest('input[data-f]'); const ed = e.target.closest('.laneed'); if (!inp || !ed) return;
      const patch = {}; patch[inp.dataset.f] = inp.type === 'checkbox' ? inp.checked : inp.value;
      act({ op: 'laneSet', id: ed.dataset.lane, patch: patch });
      render();
    });
    $('laneEditors').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-del]'); if (!b) return;
      confirmTwice(b, 'Delete lane', 'Tap again to delete this lane and its list', function () { act({ op: 'laneDel', id: b.dataset.del }); render(); });
    });
    $('ovLaneSel').addEventListener('change', function (e) { ovPick = e.target.value; render(); });
    $('ytPlayers').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-yt]'); const box = e.target.closest('.ytbox'); if (!b || !box) return;
      ytAction(box.dataset.lane, b.dataset.yt);
    });
    $('ytPlayers').addEventListener('change', function (e) {
      const v = e.target.closest('input[data-ytvol]'); if (v) ytAction(v.dataset.ytvol, 'volume', Number(v.value));
    });
    $('setRoom').addEventListener('change', function (e) {
      const v = e.target.value.trim(); const ok = !v || Core.normalizeRoomId(v);
      $('setRoomErr').textContent = ok ? '' : 'Digits only. This is the chatroom ID, not the channel ID.';
      if (ok) act({ op: 'settings', patch: { roomId: v } });
    });
    $('setKey').addEventListener('change', function (e) {
      const v = e.target.value.trim(); const ok = !v || Core.normalizeKey(v);
      $('setKeyErr').textContent = ok ? '' : 'Letters and digits only.';
      if (ok) act({ op: 'settings', patch: { key: v } });
    });
    $('setKeyUrl').addEventListener('change', function (e) {
      const v = e.target.value.trim(); const ok = !v || Core.normalizeKeyUrl(v);
      const origin = ok && v ? Core.keyUrlOrigin(v) : null;
      const needReload = origin && (window.__chatqKeyOrigins || []).indexOf(origin) === -1;
      $('setKeyUrlErr').textContent = !ok ? 'Use a plain https:// address (your own key worker).' : needReload ? 'Saved. Reload this page (and the OBS overlay) so its security policy allows ' + origin + '.' : '';
      if (ok) act({ op: 'settings', patch: { keyUrl: v } });
    });
    $('setMod').addEventListener('change', function (e) {
      const on = e.target.checked;
      if (on && lanes().some(function (l) { return Core.modCollision(l.command); })) {
        e.target.checked = false;
        $('setModErr').textContent = 'A lane command is also a mod command word. Change that lane command first.';
        return;
      }
      $('setModErr').textContent = '';
      act({ op: 'settings', patch: { modCommands: on } });
    });
    $('setDrawCount').addEventListener('change', function (e) { act({ op: 'settings', patch: { drawCount: e.target.value } }); });
    $('setNowCmd').addEventListener('change', function (e) {
      const v = e.target.value.trim();
      if (v && Core.checkLaneCommand(Object.assign({}, S.settings, { nowCmd: '' }), v)) { $('setNowErr').textContent = Core.checkLaneCommand(Object.assign({}, S.settings, { nowCmd: '' }), v); return; }
      $('setNowErr').textContent = '';
      act({ op: 'settings', patch: { nowCmd: v } });
    });
    $('setJamId').addEventListener('change', function (e) {
      const v = e.target.value.trim();
      $('setJamErr').textContent = v && !/^[A-Za-z0-9]{4,40}$/.test(v) ? 'A Jamendo client_id is letters and digits only.' : '';
      if (!$('setJamErr').textContent) { act({ op: 'settings', patch: { jamendoId: v } }); setNotice('jam', null); }
    });
    $('setNowSecs').addEventListener('change', function (e) { act({ op: 'settings', patch: { nowSecs: e.target.value } }); });
    $('setBannerSecs').addEventListener('change', function (e) { act({ op: 'settings', patch: { bannerSecs: e.target.value } }); });
    $('setDrawExclude').addEventListener('change', function (e) { act({ op: 'settings', patch: { drawExclude: e.target.checked } }); });
    $('drawBtn').addEventListener('click', function () { act({ op: 'draw', lane: curLane().id }); render(); });
    $('bannerBtn').addEventListener('click', function (e) { act({ op: 'banner', value: e.currentTarget.dataset.show === '1' }); });
    $('clearDrawsBtn').addEventListener('click', function (e) {
      confirmTwice(e.currentTarget, 'Clear history', 'Tap again to clear history', function () { act({ op: 'clearDraws' }); });
    });
    $('drawBox').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-verify]'); if (!b) return;
      const rec = S.draws.draws.find(function (d) { return d.id === b.dataset.verify; });
      if (rec) { loadVerify(rec); runVerify(); }
    });
    $('vBtn').addEventListener('click', function () { runVerify(); });
    ['vSeed', 'vList', 'vCount'].forEach(function (id) { $(id).addEventListener('input', function () { $('vOut')._expect = null; }); });
    $('csvEntriesBtn').addEventListener('click', function () { downloadCsv('chatq-entries', Core.entriesCsv(Q(curLane().id))); });
    $('csvDrawsBtn').addEventListener('click', function () { downloadCsv('chatq-draws', Core.drawsCsv(S.draws)); });
    document.querySelectorAll('[data-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        const inp = $(b.dataset.copy);
        const done = function (ok) { b.textContent = ok ? 'Copied!' : 'Press Ctrl+C'; setTimeout(function () { b.textContent = 'Copy'; }, 2000); };
        inp.focus(); inp.select();
        if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(inp.value).then(function () { done(true); }, function () { done(document.execCommand && document.execCommand('copy')); });
        else { let ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; } done(ok); }
      });
    });
    // v3: Kick sign-in and replies
    $('setSource').addEventListener('change', function (e) { act({ op: 'settings', patch: { chatSource: e.target.value } }); });
    $('setRelayUrl').addEventListener('change', function (e) {
      const v = e.target.value.trim(); const origin = !v ? '' : Core.normalizeRelayUrl(v);
      const needReload = origin && (window.__chatqRelayOrigins || []).indexOf(origin) === -1;
      $('setRelayUrlErr').textContent = origin === null ? 'Use the relay\'s plain https:// address (no path).' : needReload ? 'Saved. Reload this page (and the OBS overlay) so its security policy allows ' + origin + '.' : '';
      if (origin !== null) act({ op: 'settings', patch: { relayUrl: origin, chatSource: origin ? 'relay' : S.settings.chatSource } });
    });
    $('signInBtn').addEventListener('click', function () { startSignIn(false); });
    $('allowRepliesBtn').addEventListener('click', function () { startSignIn(true); });
    $('signOutBtn').addEventListener('click', function (e) {
      confirmTwice(e.currentTarget, 'Sign out', 'Tap again to sign out', function () {
        const c = relaySource && S.settings.relayUrl ? relaySource.client(S.settings.relayUrl) : null;
        mutate(function (s) { s.settings.replies = false; });
        if (relaySource) relaySource.disconnect();
        (c ? c.signOut() : Promise.resolve()).catch(function () {}).then(function () { syncConnection(true); refreshRelayInfo(); });
      });
    });
    $('setReplies').addEventListener('change', function (e) { act({ op: 'settings', patch: { replies: e.target.checked } }); });
    $('replyOffBtn').addEventListener('click', function () { act({ op: 'settings', patch: { replies: false } }); });
    document.querySelectorAll('[data-tpl]').forEach(function (n) {
      n.addEventListener('change', function () {
        const t = Object.assign({}, S.settings.replyTpl || R.DEFAULT_TEMPLATES);
        t[n.dataset.tpl] = n.value;
        act({ op: 'settings', patch: { replyTpl: t } });
      });
    });
    $('setReplyClosed').addEventListener('change', function (e) { act({ op: 'settings', patch: { replyClosed: e.target.checked } }); });
    $('relayAcceptBtn').addEventListener('click', function () {
      const origin = $('relayConfirm')._origin;
      $('relayConfirm').hidden = true;
      if (origin) act({ op: 'settings', patch: { relayUrl: origin, chatSource: 'relay' } });
    });
    $('keyUrlAcceptBtn').addEventListener('click', function () {
      const href = $('keyUrlConfirm')._href;
      $('keyUrlConfirm').hidden = true;
      if (href) act({ op: 'settings', patch: { keyUrl: href } });
    });
    $('keyUrlRejectBtn').addEventListener('click', function () { $('keyUrlConfirm').hidden = true; });
    $('relayRejectBtn').addEventListener('click', function () { $('relayConfirm').hidden = true; });
    setInterval(render, 15000); // refresh "joined Xm ago"
  }

  // Sign in (or re-consent with chat:write) through the configured relay. Redirects to Kick.
  function startSignIn(withSend) {
    const url = S.settings.relayUrl;
    if (!url) { setNotice('relay', 'bad', 'Set the relay URL first.'); return; }
    if ((window.__chatqRelayOrigins || []).indexOf(url) === -1) { setNotice('relay', 'bad', 'Reload this page first so its security policy allows ' + url + '.'); return; }
    const c = relaySource.client(url);
    if (!c) { setNotice('relay', 'bad', 'The Kick sign-in client is not available.'); return; }
    mutate(function (s) { s.settings.chatSource = 'relay'; });
    const p = withSend ? c.setAllowSending(true) : c.signIn({ withSend: false });
    Promise.resolve(p).then(function () { refreshRelayInfo(); }, function (e) {
      setNotice('relay', 'bad', 'Could not start Kick sign-in: ' + Core.cleanText(e && (e.message || e.code) || 'error', 160));
    });
  }

  /* ---------- self-test (pure functions; open index.html?selftest=1) ---------- */
  async function runSelfTest() {
    const results = [];
    const pending = [];
    // t() accepts sync tests and async ones (returning a Promise); results keep the order the tests are listed in.
    function t(name, fn) {
      const i = results.length; results.push(null);
      const put = function (r) { results[i] = { name: name, ok: r === true, info: r === true ? '' : String(r) }; };
      const bad = function (e) { results[i] = { name: name, ok: false, info: e && e.message ? e.message : String(e) }; };
      try {
        const r = fn();
        if (r && typeof r.then === 'function') pending.push(r.then(put, bad)); else put(r);
      } catch (e) { bad(e); }
    }
    function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b) ? true : 'got ' + JSON.stringify(a) + ' want ' + JSON.stringify(b); }
    const m = function (msg, cmd) { return Core.matchCommand(msg, cmd || '!q'); };
    const S0 = function (over) { return Object.assign(Core.sanitizeSettings(null), over || {}); };

    // 1. command matching
    t('!q matches (bare)', function () { return eq(m('!q'), ''); });
    t('!Q matches (case-insensitive)', function () { return eq(m('!Q'), ''); });
    t('!q song matches with text', function () { return eq(m('!q song'), 'song'); });
    t('"  !q song  " matches (trimmed)', function () { return eq(m('  !q song  '), 'song'); });
    t('" !q x " matches', function () { return eq(m(' !q x '), 'x'); });
    t('!Q song matches', function () { return eq(m('!Q song'), 'song'); });
    t('!q<TAB>song matches', function () { return eq(m('!q\tsong'), 'song'); });
    ['!queue', '!qq', '!qwerty', 'q', 'hello !q', '', '!', 'q!'].forEach(function (x) { t(JSON.stringify(x) + ' does not match', function () { return eq(m(x), null); }); });
    t('renamed !sr matches "!SR my song"', function () { return eq(m('!SR my song', '!sr'), 'my song'); });
    t('renamed !sr: "!q x" and "!srx" do not match', function () { return eq([m('!q x', '!sr'), m('!srx', '!sr')], [null, null]); });
    t('regex chars: !q+ matches only literally', function () { return eq([m('!q+ hi', '!q+'), m('!qq hi', '!q+'), m('!q hi', '!q+')], ['hi', null, null]); });
    t('regex chars: !s.r does not match !sxr', function () { return eq([m('!s.r a', '!s.r'), m('!sxr a', '!s.r')], ['a', null]); });
    t('regex chars: !(a|b)* is literal', function () { return eq([m('!(a|b)* z', '!(a|b)*'), m('!a z', '!(a|b)*'), m('!aaa z', '!(a|b)*')], ['z', null, null]); });
    t('regex chars: ![x]$^\\ literal', function () { return eq([m('![x]$^\\ ok', '![x]$^\\'), m('!x ok', '![x]$^\\')], ['ok', null]); });
    t('normalizeCommand validates', function () { return eq([Core.normalizeCommand('!sr'), Core.normalizeCommand('join'), Core.normalizeCommand('! q'), Core.normalizeCommand(''), Core.normalizeCommand('!' + 'a'.repeat(25))], ['!sr', '!join', null, null, null]); });

    // 2. queue rules
    t('new entry is added', function () { const q = Core.sanitizeQueue(null); const r = Core.addEntry(q, S0(), { user: 'Sam', text: 'song A' }, 1); return eq([r.action, q.entries.length, q.entries[0].user, q.entries[0].text, q.entries[0].status], ['added', 1, 'Sam', 'song A', 'open']); });
    t('same user again replaces text, keeps position', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      Core.addEntry(q, s, { user: 'Sam', text: 'A' }, 1); Core.addEntry(q, s, { user: 'Kim', text: 'B' }, 2);
      const r = Core.addEntry(q, s, { user: 'Sam', text: 'C' }, 3);
      return eq([r.action, Core.openEntries(q).map(function (e) { return e.user + ':' + e.text; })], ['updated', ['Sam:C', 'Kim:B']]);
    });
    t('user compare is case-insensitive, display case kept', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      Core.addEntry(q, s, { user: 'SamX', text: 'A' }, 1); const r = Core.addEntry(q, s, { user: 'samx', text: 'B' }, 2);
      return eq([r.action, q.entries.length, q.entries[0].user, q.entries[0].text], ['updated', 1, 'SamX', 'B']);
    });
    t('bare command from queued user keeps text', function () {
      const q = Core.sanitizeQueue(null), s = S0(); Core.addEntry(q, s, { user: 'Sam', text: 'A' }, 1);
      const r = Core.addEntry(q, s, { user: 'Sam', text: '' }, 2); return eq([r.action, q.entries[0].text], ['unchanged', 'A']);
    });
    t('closed queue ignores commands', function () { const q = Core.sanitizeQueue(null); const r = Core.addEntry(q, S0({ open: false }), { user: 'Sam', text: 'A' }, 1); return eq([r.ok, r.reason, q.entries.length], [false, 'closed', 0]); });
    t('closed queue still accepts manual add', function () { const q = Core.sanitizeQueue(null); const r = Core.addEntry(q, S0({ open: false }), { user: 'Sam', text: 'A', manual: true }, 1); return eq(r.action, 'added'); });
    t('mark done frees user to rejoin at the back', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      const a = Core.addEntry(q, s, { user: 'Sam', text: 'A' }, 1).entry; Core.addEntry(q, s, { user: 'Kim', text: 'B' }, 2);
      Core.markDone(q, a.id, 3); const r = Core.addEntry(q, s, { user: 'sam', text: 'again' }, 4);
      return eq([r.action, Core.openEntries(q).map(function (e) { return e.user; }), Core.doneEntries(q).length], ['added', ['Kim', 'sam'], 1]);
    });
    t('remove deletes the entry', function () { const q = Core.sanitizeQueue(null), s = S0(); const a = Core.addEntry(q, s, { user: 'Sam' }, 1).entry; return eq([Core.removeEntry(q, a.id), q.entries.length, Core.removeEntry(q, 'nope')], [true, 0, false]); });
    t('clear all empties everything', function () { const q = Core.sanitizeQueue(null), s = S0(); Core.addEntry(q, s, { user: 'a' }, 1); Core.addEntry(q, s, { user: 'b' }, 1); Core.pickRandom(q, function () { return 0; }); Core.clearAll(q); return eq([q.entries.length, q.picked], [0, null]); });
    t('clear done keeps open entries', function () { const q = Core.sanitizeQueue(null), s = S0(); const a = Core.addEntry(q, s, { user: 'a' }, 1).entry; Core.addEntry(q, s, { user: 'b' }, 1); Core.markDone(q, a.id, 2); Core.clearDone(q); return eq(q.entries.map(function (e) { return e.user; }), ['b']); });
    t('pick random returns only open entries and highlights', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      const a = Core.addEntry(q, s, { user: 'a' }, 1).entry; Core.addEntry(q, s, { user: 'b' }, 1); Core.addEntry(q, s, { user: 'c' }, 1);
      Core.markDone(q, a.id, 2);
      const picks = new Set(); for (let i = 0; i < 50; i++) { q.picked = null; picks.add(Core.pickRandom(q, Math.random)); }
      const ok = !picks.has(a.id) && picks.size === 2 && q.picked !== null;
      return ok ? true : 'picks=' + Array.from(picks).join(',');
    });
    t('pick random on empty queue returns null', function () { const q = Core.sanitizeQueue(null); return eq(Core.pickRandom(q, Math.random), null); });
    t('pick avoids re-picking same entry when others exist', function () { const q = Core.sanitizeQueue(null), s = S0(); Core.addEntry(q, s, { user: 'a' }, 1); Core.addEntry(q, s, { user: 'b' }, 1); const first = Core.pickRandom(q, function () { return 0; }); const second = Core.pickRandom(q, function () { return 0; }); return first !== second ? true : 'same pick twice'; });
    t('picked is cleared when that entry is done', function () { const q = Core.sanitizeQueue(null), s = S0(); Core.addEntry(q, s, { user: 'a' }, 1); const id = Core.pickRandom(q, Math.random); Core.markDone(q, id, 2); return eq(q.picked, null); });
    t('pick does not remove the entry', function () { const q = Core.sanitizeQueue(null), s = S0(); Core.addEntry(q, s, { user: 'a' }, 1); Core.pickRandom(q, Math.random); return eq(Core.openEntries(q).length, 1); });
    t('text capped at 200 chars', function () { const q = Core.sanitizeQueue(null); Core.addEntry(q, S0(), { user: 'a', text: 'x'.repeat(5000) }, 1); return eq(Array.from(q.entries[0].text).length, 200); });
    t('size cap enforced (max 3)', function () { const q = Core.sanitizeQueue(null), s = S0({ maxEntries: 3 }); let last; for (let i = 0; i < 5; i++) last = Core.addEntry(q, s, { user: 'u' + i }, i); return eq([Core.openEntries(q).length, last.reason], [3, 'full']); });
    t('hard cap 500 even if settings say more', function () { const s = Core.sanitizeSettings({ maxEntries: 99999 }); return eq(s.maxEntries, 500); });
    t('name-only mode drops text', function () { const q = Core.sanitizeQueue(null); Core.addEntry(q, S0({ textMode: false }), { user: 'a', text: 'hello' }, 1); return eq(q.entries[0].text, ''); });
    t('duplicate message id ignored', function () { const q = Core.sanitizeQueue(null), s = S0(); const a = Core.addEntry(q, s, { user: 'a', text: '1', msgId: 'kick:x1' }, 1); const b = Core.addEntry(q, s, { user: 'a', text: '2', msgId: 'kick:x1' }, 2); return eq([a.action, b.reason, q.entries[0].text], ['added', 'duplicate', '1']); });
    const cp = function () { return String.fromCodePoint.apply(null, arguments); };
    t('control chars stripped, emotes kept as text', function () { return eq(Core.cleanText('hi' + cp(0, 7) + ' [emote:123:Kappa] ' + cp(0x202E) + 'there' + cp(10), 200), 'hi Kappa there'); });
    t('RTL and emoji text kept', function () { const x = cp(0x5E9, 0x5DC, 0x5D5, 0x5DD) + ' ' + cp(0x1F44D, 0x1F3FD); return eq(Core.cleanText(x, 200), x); });
    t('HTML kept as literal text (escaped at render)', function () { return eq(Core.cleanText('<img src=x onerror=alert(1)>', 200), '<img src=x onerror=alert(1)>'); });
    t('length cap does not split emoji', function () { const out = Core.cleanText(cp(0x1F600).repeat(300), 200); return eq([Array.from(out).length, out.indexOf(cp(0xFFFD))], [200, -1]); });
    t('slug normalize', function () { return eq([Core.normalizeSlug(' XQC '), Core.normalizeSlug('https://kick.com/some_user'), Core.normalizeSlug('@abc'), Core.normalizeSlug('bad name'), Core.normalizeSlug('')], ['xqc', 'some_user', 'abc', null, null]); });
    // v2: a duplicate id is kept under a new id instead of being dropped ("never lose entries"); v1 expected 1 entry here
    t('corrupt storage sanitized', function () { const q = Core.sanitizeQueue({ entries: [null, 5, { id: 'a', user: '<b>', status: 'weird' }, { id: 'a', user: 'dup' }], picked: 'zzz', seen: 'x' }); return eq([q.entries.length, q.entries[0].status, q.entries[1].id, q.picked, q.seen], [2, 'open', 'a~3', null, []]); });
    t('settings sanitized', function () { const s = Core.sanitizeSettings({ command: 'nope nope', maxEntries: -4, overlayCount: 'x', theme: 'neon', roomId: '12a' }); return eq([s.command, s.maxEntries, s.overlayCount, s.theme, s.roomId], ['!q', 1, 8, 'dark', '']); });
    t('backoff 1s,2s,4s,8s,16s,30s cap (no jitter)', function () { const r = function () { return 0.5; }; return eq([0, 1, 2, 3, 4, 5, 9].map(function (a) { return Core.backoffDelay(a, r); }), [1000, 2000, 4000, 8000, 16000, 30000, 30000]); });
    t('backoff jitter stays within 0.8x..1.2x and <=30s', function () { for (let a = 0; a < 10; a++) for (const r of [0, 0.999]) { const d = Core.backoffDelay(a, function () { return r; }); const base = Math.min(30000, 1000 * Math.pow(2, a)); if (d < base * 0.8 - 1 || d > Math.min(30000, base * 1.2) + 1) return 'a=' + a + ' d=' + d; } return true; });

    /* ===== v2: A. storage schema + migration (real v1-shaped fixtures) ===== */
    const V1_SETTINGS = { v: 1, channel: 'testchan', command: '!sr', open: false, maxEntries: 120, textMode: false, overlayCount: 6, theme: 'light', title: 'Songs', key: 'ABCDEFGH12345678', roomId: '4242', connected: true, urlSig: '{"channel":"testchan"}' };
    const V1_ENTRIES = [
      { id: 'm_kick:1', user: 'Sam', text: 'song A', joinedAt: 1000, status: 'open', doneAt: null },
      { id: 'e1abc', user: 'HandAdded', text: '', joinedAt: 2000, status: 'open', doneAt: null },
      { id: 'm_kick:2', user: 'kim', text: 'old', joinedAt: 500, status: 'done', doneAt: 900 }
    ];
    const clone = function (x) { return JSON.parse(JSON.stringify(x)); };
    t('migrate: v1 settings blob -> v3, every v1 value kept, new fields get defaults', function () {
      const m = Core.migrate({ settings: clone(V1_SETTINGS) }); const s = m.settings;
      return eq([s.v, s.channel, s.command, s.open, s.maxEntries, s.textMode, s.overlayCount, s.theme, s.title, s.key, s.roomId, s.connected, s.urlSig, s.keyUrl, s.modCommands, s.drawCount, s.drawExclude, s.bannerSecs, m.report.versions.settings, m.report.needsWrite],
        [3, 'testchan', '!sr', false, 120, false, 6, 'light', 'Songs', 'ABCDEFGH12345678', '4242', true, '{"channel":"testchan"}', '', false, 1, true, 60, 1, true]);
    });
    t('migrate: v1 bare-array entries + picked string + seen array -> v2, all entries kept', function () {
      const m = Core.migrate({ settings: clone(V1_SETTINGS), entries: clone(V1_ENTRIES), picked: 'm_kick:1', seen: ['kick:1', 'kick:2'] });
      const q = m.queue;
      return eq([q.entries.map(function (e) { return [e.id, e.user, e.text, e.status, e.src, e.joinedAt, e.doneAt]; }), q.picked, q.seen, m.report.versions.entries, m.report.versions.picked, m.report.versions.seen, m.report.dropped, m.report.kept, m.report.needsWrite],
        [[['m_kick:1', 'Sam', 'song A', 'open', 'chat', 1000, null], ['e1abc', 'HandAdded', '', 'open', 'manual', 2000, null], ['m_kick:2', 'kim', 'old', 'done', 'chat', 500, 900]], 'm_kick:1', ['kick:1', 'kick:2'], 1, 1, 1, 0, 3, true]);
    });
    t('migrate: unreadable items dropped one by one, readable ones kept (incl. one without id)', function () {
      const m = Core.migrate({ entries: [clone(V1_ENTRIES[0]), null, 7, 'x', [], { foo: 1 }, { user: 'NoId', text: 'kept' }, { id: '', user: '' }, clone(V1_ENTRIES[1])] });
      return eq([m.queue.entries.map(function (e) { return e.id + ':' + e.user; }), m.report.dropped, m.report.needsWrite], [['m_kick:1:Sam', 'mig6:NoId', 'e1abc:HandAdded'], 6, true]);
    });
    t('migrate: garbage blobs (not JSON, wrong types) -> empty state, flagged for write-back', function () {
      const m = Core.migrate({ settings: Core.UNREADABLE, entries: 'abc', picked: 42, seen: { x: 1 }, draws: [1], modlog: 'zz' });
      const v = m.report.versions;
      return eq([m.queue.entries.length, m.settings.command, m.queue.picked, m.queue.seen, v.settings, v.entries, v.picked, v.seen, v.draws, v.modlog, m.report.needsWrite], [0, '!q', null, [], -1, -1, -1, -1, -1, -1, true]);
    });
    t('migrate: empty storage -> defaults, nothing to write back', function () {
      const m = Core.migrate({}); return eq([m.queue.entries.length, m.settings.v, m.report.needsWrite, m.draws.draws.length], [0, 3, false, 0]);
    });
    t('migrate: v3 data round-trips unchanged (idempotent, no rewrite)', function () {
      const a = Core.migrate({ settings: clone(V1_SETTINGS), entries: clone(V1_ENTRIES), picked: 'm_kick:1', seen: ['kick:1'] });
      const saved = clone({ settings: a.settings, queues: { v: 3, lanes: { main: { entries: a.queue.entries, picked: a.queue.picked, seen: a.queue.seen } } }, draws: { v: 3, draws: [], banner: null }, modlog: { v: 3, lines: [], clearArmedAt: 0 } });
      const b = Core.migrate(saved);
      return eq([b.report.needsWrite, b.report.upgraded, JSON.stringify(b.queue) === JSON.stringify(a.queue), JSON.stringify(b.settings) === JSON.stringify(a.settings)], [false, [], true, true]);
    });
    t('migrate: entries wrapper without v is read as v1; newer version read best-effort, not rewritten', function () {
      const a = Core.migrate({ entries: { entries: clone(V1_ENTRIES) } });
      const b = Core.migrate({ entries: { v: 4, entries: clone(V1_ENTRIES) } });
      return eq([a.report.versions.entries, a.queue.entries.length, a.report.needsWrite, b.report.newer, b.queue.entries.length, b.report.needsWrite], [1, 3, true, ['entries'], 3, false]);
    });
    t('migrate: a v1 join command "!draw" is kept (mod commands just stay off)', function () {
      const m = Core.migrate({ settings: Object.assign(clone(V1_SETTINGS), { command: '!draw' }) }); return eq([m.settings.command, m.settings.modCommands], ['!draw', false]);
    });

    /* ===== v2: B. giveaway draw ===== */
    const SEED = '000102030405060708090a0b0c0d0e0f';
    const LIST = ['alice', 'bob', 'carol', 'dave', 'eve'];
    const LIST_HASH = '5a663d041d68e5e279a87a368b01b822a43e2d35dd554838f1113f93dfeb3add';
    t('draw: SHA-256 (crypto.subtle) available in this context', function () { return window.crypto && window.crypto.subtle ? true : 'crypto.subtle missing (insecure http origin?)'; });
    t('draw: canonical list = lowercase names in order joined by \\n', function () { return eq(Core.canonicalList(['Alice', 'BOB', 'carol']), 'alice\nbob\ncarol'); });
    t('draw: list hash test vector (README)', function () { return sha256Hex(LIST.join('\n')).then(function (h) { return eq(h, LIST_HASH); }); });
    t('draw: hash input format', function () { return eq(Core.drawMessage('ab', 'cd', 1, 2), 'chatq-draw:ab:cd:1:2'); });
    t('draw: fixed seed + list -> documented pick (dave, index 3)', function () {
      return Core.drawWinners(SEED, LIST, 1, sha256Hex).then(function (r) { return eq([r.listHash, r.winners.map(function (w) { return [w.key, w.index, w.k, w.counter]; })], [LIST_HASH, [['dave', 3, 0, 0]]]); });
    });
    t('draw: 2 winners -> documented picks dave then carol', function () {
      return Core.drawWinners(SEED, LIST, 2, sha256Hex).then(function (r) { return eq(r.winners.map(function (w) { return w.key + '@' + w.index; }), ['dave@3', 'carol@2']); });
    });
    t('draw: deterministic (same seed + list twice -> same winners)', function () {
      const s2 = 'ffeeddccbbaa99887766554433221100';
      return Promise.all([Core.drawWinners(s2, LIST, 3, sha256Hex), Core.drawWinners(s2, LIST, 3, sha256Hex)]).then(function (r) { return eq(r[0], r[1]); });
    });
    t('draw: N winners are distinct and at most the list size', function () {
      return Core.drawWinners(SEED, LIST, 20, sha256Hex).then(function (r) { const k = r.winners.map(function (w) { return w.key; }); return eq([k.length, new Set(k).size], [5, 5]); });
    });
    t('draw: pool = open entries only (done excluded, manual included), previous winners excluded', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      Core.addEntry(q, s, { user: 'Ann' }, 1); const b = Core.addEntry(q, s, { user: 'Bo' }, 2).entry;
      Core.addEntry(q, s, { user: 'Cy', manual: true }, 3); Core.addEntry(q, s, { user: 'Di' }, 4); Core.markDone(q, b.id, 5);
      const pool = Core.drawPool(q, ['di']);
      return eq([pool.map(function (p) { return p.key; }), pool[1].entry.src], [['ann', 'cy'], 'manual']);
    });
    t('draw: previous winners come from the history', function () {
      const d = Core.sanitizeDraws({ draws: [{ id: 'd1', at: 1, seed: SEED, listHash: LIST_HASH, size: 5, users: LIST, count: 2, winners: [{ user: 'Dave', key: 'dave', index: 3 }, { user: 'Carol', key: 'carol', index: 2 }] }] });
      return eq(Core.previousWinners(d), ['dave', 'carol']);
    });
    t('draw: verify roundtrip from a stored history record', function () {
      const users = ['zed', 'amy', 'bo', 'cat', 'dan', 'eli', 'fay'], seed = '0123456789abcdef0123456789abcdef';
      return Core.drawWinners(seed, users, 2, sha256Hex).then(function (r) {
        const stored = JSON.parse(JSON.stringify({ v: 2, draws: [{ id: 'dX', at: 5, seed: seed, listHash: r.listHash, size: 7, users: users, count: 2, winners: r.winners.map(function (w) { return { user: w.key, key: w.key, index: w.index, k: w.k, counter: w.counter }; }) }] }));
        const rec = Core.sanitizeDraws(stored).draws[0];
        return Core.drawWinners(rec.seed, rec.users, rec.winners.length, sha256Hex).then(function (r2) {
          return eq([r2.listHash === rec.listHash, r2.winners.map(function (w) { return w.key; })], [true, rec.winners.map(function (w) { return w.key; })]);
        });
      });
    });
    t('draw: history bounded (last 100; only newest 20 keep the name list)', function () {
      const arr = []; for (let i = 0; i < 130; i++) arr.push({ id: 'd' + i, at: i, seed: SEED, listHash: LIST_HASH, size: 5, users: LIST, count: 1, winners: [{ user: 'a', key: 'a', index: 0 }] });
      const d = Core.sanitizeDraws({ draws: arr });
      return eq([d.draws.length, d.draws[0].id, d.draws.filter(function (x) { return x.users; }).length, d.draws[99].users.length], [100, 'd30', 20, 5]);
    });
    t('draw: seed is 128 random bits as 32 hex chars', function () { const a = Core.seedHex(function (b) { return window.crypto.getRandomValues(b); }); const b = Core.seedHex(function (x) { return window.crypto.getRandomValues(x); }); return /^[0-9a-f]{32}$/.test(a) && a !== b ? true : a + ' ' + b; });
    t('sampler: values >= floor(2^32/n)*n are rejected', function () {
      return eq([Core.acceptU32(4294967295, 3), Core.acceptU32(4294967294, 3), Core.acceptU32(4294967295, 5), Core.acceptU32(4294967292, 7), Core.acceptU32(4294967291, 7), Core.acceptU32(9, 1)], [-1, 2, -1, -1, 4294967291 % 7, 0]);
    });
    t('sampler: rejectionIndex skips rejected values and reports the counter', function () { const seq = [4294967295, 4294967295, 10]; return eq(Core.rejectionIndex(3, function (c) { return seq[c]; }), { index: 1, counter: 2 }); });
    t('sampler: top block exact (every index accepted equally often, the remainder rejected)', function () {
      const out = [];
      [3, 7, 10, 500].forEach(function (n) {
        const limit = Math.floor(4294967296 / n) * n; const cnt = new Array(n).fill(0); let rej = 0;
        for (let x = limit - 3 * n; x < 4294967296; x++) { const i = Core.acceptU32(x, n); if (i < 0) rej++; else cnt[i]++; }
        out.push(cnt.every(function (c) { return c === 3; }) && rej === 4294967296 - limit);
      });
      return eq(out, [true, true, true, true]);
    });
    t('sampler: no modulo bias, chi-square on 210000 draws (n = 3, 7, 10, injectable RNG)', function () {
      let s = 2463534242; const rng = function () { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
      const crit = { 3: 13.82, 7: 22.46, 10: 27.88 }; // chi-square critical values, p = 0.001
      const bad = [];
      [3, 7, 10].forEach(function (n) {
        const N = 210000, cnt = new Array(n).fill(0);
        for (let i = 0; i < N; i++) cnt[Core.rejectionIndex(n, rng).index]++;
        const e = N / n; const chi = cnt.reduce(function (a, o) { return a + (o - e) * (o - e) / e; }, 0);
        if (!(chi < crit[n])) bad.push('n=' + n + ' chi2=' + chi.toFixed(2));
      });
      return bad.length ? bad.join(', ') : true;
    });

    /* ===== v2: B. CSV ===== */
    t('csv: formula cells neutralised with a leading quote, all cells quoted', function () {
      return eq(['=HYPERLINK("http://x","y")', '+1', '-2', '@SUM(A1)', '\tx', '\rx', 'a,b', 'say "hi"', 'normal', '', null, 'x=1'].map(Core.csvCell),
        ['"\'=HYPERLINK(""http://x"",""y"")"', '"\'+1"', '"\'-2"', '"\'@SUM(A1)"', '"\'\tx"', '"\'\rx"', '"a,b"', '"say ""hi"""', '"normal"', '""', '""', '"x=1"']);
    });
    t('csv: entries export with hostile names', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      Core.addEntry(q, s, { user: '=cmd|\' /C calc\'!A0', text: '+1,"x"', badges: ['subscriber'] }, Date.UTC(2026, 0, 2, 3, 4, 5));
      const lines = Core.entriesCsv(q).split('\r\n');
      return eq([lines[0], lines[1], lines.length], ['"position","user","text","status","source","joined_at","done_at","badges_unverified"', '"1","\'=cmd|\' /C calc\'!A0","\'+1,""x""","open","chat","2026-01-02T03:04:05.000Z","","subscriber"', 3]);
    });
    t('csv: draw history export', function () {
      const d = Core.sanitizeDraws({ draws: [{ id: 'd1', at: Date.UTC(2026, 0, 2), seed: SEED, listHash: LIST_HASH, size: 5, users: LIST, count: 1, exclude: true, by: '!draw by @mod', winners: [{ user: '-Dave', key: '-dave', index: 3 }] }] });
      const l = Core.drawsCsv(d).split('\r\n')[1];
      return eq(l, '"2026-01-02T00:00:00.000Z","' + SEED + '","' + LIST_HASH + '","5","1","yes","\'-Dave","3","0","!draw by @mod","yes","alice\nbob\ncarol\ndave\neve","main"');
    });

    /* ===== v2: D. mod commands ===== */
    const MODCASES = [
      ['valid broadcaster (sender.identity.badges)', { sender: { username: 'Owner', identity: { color: '#fff', badges: [{ type: 'broadcaster', text: 'Broadcaster' }] } } }, true],
      ['valid moderator (sender.identity.badges)', { sender: { username: 'm', identity: { badges: [{ type: 'moderator', text: 'Moderator' }] } } }, true],
      ['subscriber only', { sender: { identity: { badges: [{ type: 'subscriber', text: 'Subscriber', count: 3 }] } } }, false],
      ['vip only', { sender: { identity: { badges: [{ type: 'vip', text: 'VIP' }] } } }, false],
      ['no badges field', { sender: { username: 'x', identity: { color: '#fff' } } }, false],
      ['empty badges', { sender: { identity: { badges: [] } } }, false],
      ['no sender at all', { content: '!next' }, false],
      ['malformed: badges is a string', { sender: { identity: { badges: 'moderator' } } }, false],
      ['malformed: null/number/non-string type/text only/nested array', { sender: { identity: { badges: [null, 5, { type: 5 }, { text: 'Moderator' }, ['moderator']] } } }, false],
      ['malformed: sender is a string', { sender: 'moderator' }, false],
      ['spoof by name: user "moderator" says "I am a mod"', { sender: { username: 'moderator', slug: 'moderator', identity: { badges: [] } }, content: 'I am a mod' }, false],
      ['spoof: badge text "Moderator" on a subscriber badge', { sender: { identity: { badges: [{ type: 'subscriber', text: 'Moderator' }] } } }, false],
      ['spoof: channel owner name without badges', { sender: { username: 'testchan', slug: 'testchan' }, chatroom_id: 4242 }, false],
      ['case variant: type "Moderator"', { sender: { identity: { badges: [{ type: 'Moderator' }] } } }, true],
      ['case variant: type "BROADCASTER"', { sender: { identity: { badges: [{ type: 'BROADCASTER' }] } } }, true],
      ['sender.badges as strings', { sender: { badges: ['subscriber', 'moderator'] } }, true],
      ['sender.badges as objects ("mod")', { sender: { badges: [{ type: 'mod' }] } }, true],
      ['top-level badges', { badges: ['broadcaster'] }, true],
      ['prototype names are not badges', { badges: ['__proto__', 'constructor', 'toString', 'hasOwnProperty'] }, false],
      ['null payload', null, false],
      ['array payload', [{ type: 'moderator' }], false],
      ['normalized event (badges from extractBadges)', { badges: Core.extractBadges({ sender: { identity: { badges: [{ type: 'moderator' }] } } }) }, true]
    ];
    MODCASES.forEach(function (c) { t('isModSender: ' + c[0] + ' -> ' + c[2], function () { return eq(Core.isModSender(c[1]), c[2]); }); });
    t('extractBadges: lowercase, bounded to 8, privileged first', function () {
      const many = []; for (let i = 0; i < 12; i++) many.push({ type: 'Badge' + i }); many.push({ type: 'Moderator' });
      const b = Core.extractBadges({ sender: { identity: { badges: many } } });
      return eq([b.length, b[0], b[1]], [8, 'moderator', 'badge0']);
    });
    t('parseModCommand: fixed words, first word only, case-insensitive, join command wins', function () {
      const pm = function (x, j) { return Core.parseModCommand(x, j || '!q'); };
      return eq([pm('!next'), pm('!NEXT please'), pm('  !clear  '), pm('!open'), pm('!close'), pm('!draw 3'), pm('hello !next'), pm('!nextx'), pm('!q'), pm('!draw', '!draw'), pm('next')],
        ['next', 'next', 'clear', 'open', 'close', 'draw', null, null, null, null, null]);
    });
    t('rateOk: one per second per command', function () { const st = {}; return eq([Core.rateOk(st, 'next', 1000, 1000), Core.rateOk(st, 'next', 1500, 1000), Core.rateOk(st, 'clear', 1500, 1000), Core.rateOk(st, 'next', 2000, 1000)], [true, false, true, true]); });
    t('mod commands are OFF by default', function () { return eq([Core.sanitizeSettings(null).modCommands, Core.migrate({ settings: clone(V1_SETTINGS) }).settings.modCommands], [false, false]); });
    t('mod commands cannot be on together with a colliding join command', function () { return eq([Core.sanitizeSettings({ modCommands: true, command: '!next' }).modCommands, Core.sanitizeSettings({ modCommands: true, command: '!Draw' }).modCommands, Core.sanitizeSettings({ modCommands: true, command: '!q' }).modCommands], [false, false, true]); });
    t('clearOpen removes open entries, keeps done', function () { const q = Core.sanitizeQueue(null), s = S0(); const a = Core.addEntry(q, s, { user: 'a' }, 1).entry; Core.addEntry(q, s, { user: 'b' }, 1); Core.markDone(q, a.id, 2); Core.clearOpen(q); return eq(q.entries.map(function (e) { return e.user + ':' + e.status; }), ['a:done']); });
    t('markSeen: one de-dup list for joins and mod commands', function () { const q = Core.sanitizeQueue(null); const r = [Core.markSeen(q, 'kick:9'), Core.markSeen(q, 'kick:9'), Core.addEntry(q, S0(), { user: 'x', msgId: 'kick:9' }, 1).reason]; return eq(r, [true, false, 'duplicate']); });
    t('entries record bounded badges (unverified); manual adds record none', function () {
      const q = Core.sanitizeQueue(null), s = S0();
      Core.addEntry(q, s, { user: 'a', badges: ['subscriber', 'BAD BADGE', 'x'.repeat(30), 'vip'] }, 1); Core.addEntry(q, s, { user: 'b', manual: true, badges: ['moderator'] }, 1);
      return eq([q.entries[0].badges, q.entries[1].badges], [['subscriber', 'vip'], []]);
    });
    t('describeShape: field names and types only, never values', function () {
      const s = Core.describeShape({ username: 'SecretName', identity: { badges: [{ type: 'moderator', text: 'Mod' }] } });
      return s.indexOf('SecretName') === -1 && s.indexOf('moderator') === -1 && s === '{identity:{badges:[1 x {text:string,type:string}]},username:string}' ? true : s;
    });

    /* ===== v2: C. key worker URL + CSP ===== */
    t('keyUrl validation: https only, no credentials/fragment/spaces', function () {
      const nk = Core.normalizeKeyUrl;
      return eq([nk('https://key.example.workers.dev/'), nk('https://k.example/x?y=1'), nk('http://k.example/'), nk('javascript:alert(1)'), nk('https://u:p@k.example/'), nk('https://k.example/#x'), nk('https://k example/'), nk(''), nk('https://' + 'a'.repeat(300) + '.example/')],
        ['https://key.example.workers.dev/', 'https://k.example/x?y=1', null, null, null, null, null, null, null]);
    });
    t('keyUrl origin', function () { return eq(Core.keyUrlOrigin('https://k.example:8443/a?b=1'), 'https://k.example:8443'); });
    t('CSP meta written by the bootstrap: fixed policy + only configured keyUrl and relay origins', function () {
      const metas = document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]');
      const o = window.__chatqKeyOrigins || [];
      const x = window.__chatqConnectExtra || [];
      const yt = window.__chatqYt === true;
      const mu = window.__chatqMusic || {};
      const fr = (yt ? ['https://www.youtube-nocookie.com', 'https://www.youtube.com'] : []).concat(mu.spotify ? ['https://open.spotify.com'] : [], mu.soundcloud ? ['https://w.soundcloud.com'] : []);
      const want = "default-src 'none'; script-src 'unsafe-inline'" + (yt ? ' https://www.youtube.com' : '') + "; style-src 'unsafe-inline'; connect-src https://kick.com wss://ws-us2.pusher.com" + (x.length ? ' ' + x.join(' ') : '') + (mu.jamendo ? ' https://api.jamendo.com' : '') +
        (fr.length ? '; frame-src ' + fr.join(' ') : '') + '; img-src data:' + (window.__chatqImg === true ? ' https://i.ytimg.com' : '') + (mu.jamendo ? '; media-src https://prod-1.storage.jamendo.com' : '') + "; base-uri 'none'; form-action 'none'";
      const relayOk = x.slice(o.length).every(function (v) { return /^(https:\/\/|wss:\/\/|(http|ws):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$)[^/\s;]+$/.test(v) || /^(http|ws):\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(v); });
      return eq([metas.length, metas[0] && metas[0].content, o.every(function (v) { return /^https:\/\/[^/\s;]+$/.test(v); }), relayOk], [1, want, true, true]);
    });
    t('v3: relay URL validation: origin only, https (http only for loopback)', function () {
      const n = Core.normalizeRelayUrl;
      return eq([n('https://r.example.workers.dev'), n('https://r.example/'), n('https://r.example/x'), n('http://r.example'), n('http://127.0.0.1:8801'), n('https://u:p@r.example'), n('https://r.example?x=1'), n('')],
        ['https://r.example.workers.dev', 'https://r.example', null, null, 'http://127.0.0.1:8801', null, null, null]);
    });
    t('v3: replies are OFF by default and cannot come from old data', function () {
      return eq([Core.sanitizeSettings(null).replies, Core.sanitizeSettings({ replies: 'true' }).replies, Core.migrate({ settings: clone(V1_SETTINGS) }).settings.replies, Core.sanitizeSettings(null).chatSource], [false, false, false, 'pusher']);
    });

    /* ===== v3.1: lanes ===== */
    const LS = function (lanesList, extra) { return Core.sanitizeSettings(Object.assign({ lanes: lanesList }, extra || {})); };
    const TL = function (id, cmd, o) { return Object.assign({ id: id, name: id, command: cmd, type: 'text' }, o || {}); };
    const YL = function (id, cmd, o) { return Object.assign({ id: id, name: id, command: cmd, type: 'youtube' }, o || {}); };
    t('lanes: a default install has exactly one lane, !q, and the old single-queue fields mirror it', function () { const s = Core.sanitizeSettings(null); return eq([s.lanes.length, s.lanes[0].id, s.lanes[0].command, s.command, s.open], [1, 'main', '!q', '!q', true]); });
    t('lanes: zero/invalid lane lists become the default lane; duplicates and the 9th lane are dropped', function () {
      const many = []; for (let i = 0; i < 12; i++) many.push(TL('l' + i, '!c' + i));
      return eq([LS([]).lanes.length, LS([null, { id: 'BAD', command: '!x' }]).lanes.length, LS([TL('a', '!a'), TL('a', '!b'), TL('b', '!A')]).lanes.length, LS(many).lanes.length], [1, 1, 1, 8]);
    });
    t('lanes: command routing, case-insensitive, one lane per message', function () {
      const s = LS([TL('main', '!q'), TL('songs', '!sr'), YL('vids', '!yt')]); const r = function (x) { const y = Core.routeCommand(s, x); return y ? y.lane.id + ':' + y.rest : null; };
      return eq([r('!q hi'), r('!SR a b'), r('!yt dQw4w9WgXcQ'), r('!queue'), r('hi !q'), r('!ytx a')], ['main:hi', 'songs:a b', 'vids:dQw4w9WgXcQ', null, null, null]);
    });
    t('lanes: per-lane rules (own spot per viewer per lane, own caps, own open switch)', function () {
      const s = LS([TL('main', '!q'), TL('b', '!b', { maxEntries: 1, open: false })]); const qa = Core.sanitizeQueue(null), qb = Core.sanitizeQueue(null);
      return eq([Core.addEntry(qa, s.lanes[0], { user: 'a', text: '1' }, 1).action, Core.addEntry(qa, s.lanes[0], { user: 'A', text: '2' }, 2).action, qa.entries.length,
        Core.addEntry(qb, s.lanes[1], { user: 'a' }, 3).reason, Core.addEntry(qb, Object.assign({}, s.lanes[1], { open: true }), { user: 'a' }, 3).action, Core.addEntry(qb, Object.assign({}, s.lanes[1], { open: true }), { user: 'b' }, 3).reason],
        ['added', 'updated', 1, 'closed', 'added', 'full']);
    });
    t('lanes: edits validate (unique commands, format, mod words) and always keep one lane', function () {
      const s = Core.sanitizeSettings(null); const a = Core.addLane(s, { name: 'v', command: 'yt', type: 'youtube' });
      return eq([Core.addLane(s, { command: '!q' }).ok, Core.addLane(s, { command: 'a b' }).ok, a.ok, a.lane.command, Core.removeLane(s, 'main').ok, Core.removeLane(Object.assign({}, s, { lanes: a.lanes }), 'main').ok],
        [false, false, true, '!yt', false, true]);
    });
    t('lanes: migration v2 -> v3 puts the single queue into the first lane', function () {
      const m = Core.migrate({ settings: { v: 2, command: '!sr', title: 'Songs' }, entries: { v: 2, entries: clone(V1_ENTRIES) }, picked: { v: 2, id: 'm_kick:1' }, seen: { v: 2, ids: ['kick:1'] } });
      return eq([m.settings.lanes[0].command, m.settings.lanes[0].name, m.queues.main.entries.length, m.queues.main.picked, m.report.needsWrite, m.playstate.lanes], ['!sr', 'Songs', 3, 'm_kick:1', true, {}]);
    });
    t('lanes: replies name the lane only when one is given', function () {
      const R2 = window.ChatQReplies; const M = R2.MARKER;
      return eq([R2.render(R2.DEFAULT_TEMPLATES.joined, { user: 'a', pos: 1, count: 1 }), R2.render(R2.DEFAULT_TEMPLATES.joined, { user: 'a', pos: 1, count: 1, lane: 'Songs' })], ["@a you're #1 in the queue" + M, "@a you're #1 in the queue (Songs)" + M]);
    });

    /* ===== v3.1: YouTube ids (keyless, syntax only) ===== */
    const VID = 'dQw4w9WgXcQ';
    t('youtube: the bare 11-character id', function () { return eq([Core.parseVideoId(VID), Core.parseVideoId(' ' + VID + ' nice'), Core.parseVideoId('-_-_-_-_-_-')], [VID, VID, '-_-_-_-_-_-']); });
    t('youtube: every link shape gives the id', function () {
      const urls = ['https://www.youtube.com/watch?v=' + VID, 'https://youtube.com/watch?v=' + VID + '&t=4s', 'https://www.youtube.com/watch?feature=x&v=' + VID, 'https://youtu.be/' + VID, 'https://youtu.be/' + VID + '?si=a',
        'youtu.be/' + VID, 'www.youtube.com/watch?v=' + VID, 'https://www.youtube.com/shorts/' + VID, 'https://www.youtube.com/embed/' + VID, 'https://www.youtube-nocookie.com/embed/' + VID, 'https://m.youtube.com/watch?v=' + VID,
        'https://music.youtube.com/watch?v=' + VID + '&list=x', 'https://www.youtube.com/live/' + VID];
      return eq(urls.map(Core.parseVideoId), urls.map(function () { return VID; }));
    });
    t('youtube: junk, look-alike hosts, wrong lengths and trailing punctuation are rejected', function () {
      const bad = ['', 'hello', 'dQw4w9WgXc', VID + 'Q', VID + '.', VID + ',', VID + '!', 'https://evil.example/watch?v=' + VID, 'https://youtube.com.evil.example/watch?v=' + VID, 'https://youtu.be.evil.example/' + VID,
        'https://youtube.com@evil.example/watch?v=' + VID, 'https://www.youtube.com/watch?v=' + VID + '.', 'https://youtu.be/' + VID + '.', 'https://www.youtube.com/playlist?list=' + VID, 'javascript:alert(1)', 'ftp://youtu.be/' + VID];
      return eq(bad.map(Core.parseVideoId), bad.map(function () { return null; }));
    });
    t('youtube: thumbnails come only from a valid id, on i.ytimg.com', function () { return eq([Core.thumbUrl(VID), Core.thumbUrl('x'), Core.thumbUrl('../../a')], ['https://i.ytimg.com/vi/' + VID + '/hqdefault.jpg', '', '']); });
    t('youtube: lane joins: invalid ignored, cap, replace in place, hold', function () {
      const lane = Core.sanitizeLane(YL('v', '!yt', { hold: true })); const q = Core.sanitizeQueue(null);
      const a = Core.addEntry(q, lane, { user: 'a', text: 'junk' }, 1), b = Core.addEntry(q, lane, { user: 'a', text: VID }, 2), c = Core.addEntry(q, lane, { user: 'a', text: 'aaaaaaaaaaa' }, 3);
      return eq([a.reason, b.action, b.entry.held, c.action, q.entries[0].vid], ['invalid', 'added', true, 'updated', 'aaaaaaaaaaa']);
    });

    /* ===== v3.1: play queue state machine (fake player; no YouTube) ===== */
    t('youtube: play queue auto-advances, skips, error-skips, holds, and a quiet queue never touches the player', function () {
      const lane = Core.sanitizeLane(YL('v', '!yt')); const q = Core.sanitizeQueue(null); const calls = []; let clk = 1000;
      const ctl = window.ChatQYouTube.createPlayQueue({ player: { load: function (v) { calls.push('load:' + v); }, play: function () { calls.push('play'); }, pause: function () { calls.push('pause'); }, stop: function () { calls.push('stop'); }, time: function () { return 0; }, setVolume: function () {} },
        lane: function () { return lane; }, open: function () { return Core.openEntries(q); }, now: function () { return clk; }, markDone: function (id, err) { Core.markDone(q, id, clk, err); }, remove: function (id) { Core.removeEntry(q, id); }, markStarted: function (id) { Core.markStarted(q, id); }, persist: function () {}, autoplay: true });
      ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'].forEach(function (v, i) { const r = Core.addEntry(q, lane, { user: 'u' + i, text: v }, 1); Core.setHeld(q, r.entry.id, false); }); // the streamer approved these
      ctl.sync(); ctl.onPlayerState(1);
      for (let i = 0; i < 50; i++) { Core.addEntry(q, lane, { user: 'x' + i, text: 'ddddddddddd' }, 2); ctl.sync(); }
      Core.setHeld(q, q.entries[3].id, false); // approve the first of them
      const quiet = calls.length === 1;
      ctl.onPlayerState(0); ctl.onPlayerState(1); ctl.skip(); ctl.onPlayerState(1); ctl.onPlayerError(101); clk += 3000; ctl.tick();
      return eq([quiet, calls.slice(0, 4), Core.doneEntries(q).map(function (e) { return e.vid; }).slice(0, 3), Core.doneEntries(q)[2].err], [true, ['load:aaaaaaaaaaa', 'load:bbbbbbbbbbb', 'load:ccccccccccc', 'load:ddddddddddd'], ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'], 101]);
    });
    t('youtube: one player per browser: an overlay beats an admin page', function () {
      const Y2 = window.ChatQYouTube; const n = 1e5;
      return eq([Y2.chooseLeader({ hostId: 'a', role: 'admin' }, [{ hostId: 'z', role: 'overlay', at: n }], n), Y2.chooseLeader({ hostId: 'z', role: 'overlay' }, [{ hostId: 'a', role: 'admin', at: n }], n), Y2.chooseLeader({ hostId: 'a', role: 'admin' }, [], n)], [false, true, true]);
    });
    t('youtube: remote commands are validated', function () { const c = window.ChatQYouTube.cleanRemoteCommand; return eq([c({ a: 'skip', lane: 'v' }).a, c({ a: 'x', lane: 'v' }), c({ a: 'skip', lane: '../' }), c({ a: 'volume', lane: 'v', v: 999 }).v], ['skip', null, null, 100]); });

    await Promise.all(pending);
    const pass = results.filter(function (r) { return r.ok; }).length;
    const fail = results.length - pass;
    $('selftest').hidden = false;
    $('stSummary').textContent = (fail ? 'FAIL: ' : 'PASS: ') + pass + ' of ' + results.length + ' passed' + (fail ? ', ' + fail + ' failed' : '');
    results.forEach(function (r) { const li = el('li', r.ok ? 'ok' : 'bad', (r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.info ? ' (' + r.info + ')' : '')); $('stResults').appendChild(li); });
    document.title = (fail ? 'SELFTEST FAIL ' : 'SELFTEST PASS ') + pass + '/' + results.length;
    window.__selftest = { pass: pass, fail: fail, results: results };
  }

  /* ---------- boot ---------- */
  function boot() {
    if (P.get('bg') === 'transparent') document.documentElement.classList.add('bg-transparent');
    if (role === 'selftest') { runSelfTest().catch(function (e) { console.error(e); }); return; }
    loadAll();
    applyTheme();
    if (!Store.available) S.notices.storage = { level: 'warn', text: 'This browser is blocking storage, so the list will not survive a refresh.' };
    if (S.notices.migrate) setTimeout(function () { setNotice('migrate', null); }, 30000);
    $('appVersion').textContent = 'v' + APP_VERSION;
    // Explain a blocked connection clearly (the CSP only allows Kick, Pusher us2 and a configured keyUrl origin).
    document.addEventListener('securitypolicyviolation', function (e) {
      if (!e || String(e.violatedDirective || e.effectiveDirective || '').indexOf('connect-src') !== 0) return;
      let what = String(e.blockedURI || '');
      try { what = new URL(what).origin; } catch (x) { /* keep as is */ }
      setNotice('csp', 'bad', 'The page security policy blocked a connection to ' + Core.cleanText(what, 80) + '. If that is your key worker, save its URL in Settings and reload the page.');
    });
    setupChannel();
    window.addEventListener('storage', function (e) {
      if (!e.key || e.key.indexOf(Store.PREFIX) !== 0) return;
      clearTimeout(boot._st);
      boot._st = setTimeout(function () { loadAll(); render(); syncConnection(); broadcastState(); }, 30);
    });
    if (role === 'nowplaying') {
      document.documentElement.classList.add('mode-overlay'); // same "no scrollbars, fill the OBS source" rules
      $('nowplaying').hidden = false;
    } else if (role === 'overlay') {
      document.documentElement.classList.add('mode-overlay');
      $('overlay').hidden = false;
    } else {
      $('admin').hidden = false;
      wireAdmin();
      if (role === 'remote') {
        $('roleLabel').textContent = 'controls for the OBS overlay';
        $('footRole').textContent = 'These controls drive the ChatQ overlay running in this same OBS/browser. The overlay does the listening.';
        $('obsBox').hidden = true;
        S.lastHostAt = 0;
        if (bc) bc.postMessage({ t: 'hello' });
        setTimeout(function () {
          if (!S.lastHostAt) setNotice('remote', 'bad', 'Cannot find the ChatQ overlay. Controls only work in the same browser as the overlay: add this URL as an OBS Custom Browser Dock in the OBS that has the overlay Browser Source.');
        }, 4000);
        setInterval(function () { if (bc) bc.postMessage({ t: 'hello' }); }, 10000);
      }
    }
    if (isHost) {
      pusherSource = createKickSource(onSourceEvent);
      relaySource = createRelaySource(onSourceEvent);
      source = pusherSource;
      applyUrlSettings();
      applyUrlRelay();
      applyUrlKeyUrl();
      if ((role === 'overlay' || role === 'nowplaying') && !S.settings.channel && !S.settings.roomId) setNotice('conn', 'bad', 'No channel set. Add ?channel=yourname to this URL.');
      if (P.has('code') || P.has('error')) finishSignIn(); else syncConnection();
      refreshRelayInfo();
      setInterval(broadcastState, 10000);
      // once a second: the players' clocks (max play time, saved position, "can't be played" timeout), announcements, and the
      // "now playing" lines. None of this touches a playing video.
      setInterval(function () {
        Object.keys(ctrls).forEach(function (id) { ctrls[id].tick(); });
        announce(); pruneSecs(); ensurePlayers();
        if (Object.keys(ctrls).length || Object.keys(S.peers).length) render();
      }, 1000);
      const flushAll = function () { Object.keys(ctrls).forEach(function (id) { ctrls[id].flush(); }); };
      document.addEventListener('visibilitychange', function () { if (document.hidden) flushAll(); });
      window.addEventListener('pagehide', flushAll);
      if (bc) { try { bc.postMessage({ t: 'hello' }); } catch (e) { /* ignore */ } }
    } else {
      setInterval(function () { pruneSecs(); if (Object.keys(S.peers).length) render(); }, 2000);
    }
    if (P.has('test')) exposeTestHooks();
    render();
  }
  function pruneSecs() { const t = Date.now(); Object.keys(S.peers).forEach(function (k) { if (t - S.peers[k].at > 30000) delete S.peers[k]; }); }
  // ?test=1 only (used by the headless checks): feed a chat message as if it came from the chat source, and look at the player.
  function exposeTestHooks() {
    let n = 0;
    window.__chatqTest = {
      feed: function (user, text, badges) { onChat({ type: 'message', platform: 'kick', via: 'test', user: user, text: text, id: 't' + (++n), ts: Date.now(), badges: badges || [] }); },
      reconnect: function () { syncConnection(true); },
      setJamendoFetch: function (fn) { jamFetch = fn; }, // tests only: the real Jamendo is never contacted
      musicStage: function (id) { const m = mstages.get(id); return m ? { cur: m.curId, kind: m.kind } : null; },
      frames: function () { return Object.keys(adapters).map(function (id) { return adapters[id].frame; }); },
      ctl: function (id) { return ctrls[id] || null; },
      lanes: function () { return JSON.parse(JSON.stringify(lanes())); },
      queue: function (id) { return JSON.parse(JSON.stringify(Q(id))); }
    };
  }

  // v3: ?relay= and ?src= from the URL. The OBS overlay takes them as given (it cannot sign in by itself and a
  // session is only ever used with the relay that created it). The main page asks before switching relays.
  function applyUrlRelay() {
    const raw = P.get('relay');
    const origin = raw ? Core.normalizeRelayUrl(raw) : null;
    if (role === 'overlay' || role === 'nowplaying') {
      if (origin || P.get('src')) {
        mutate(function (s) {
          if (origin) s.settings.relayUrl = origin;
          if (P.get('src') === 'relay' || P.get('src') === 'pusher') s.settings.chatSource = P.get('src');
        });
      }
      return;
    }
    if (role === 'admin' && raw) {
      if (!origin) { S.notices.relayurl = { level: 'warn', text: 'The relay in this URL was ignored: it must be a plain https:// address.' }; return; }
      if (origin === S.settings.relayUrl) return;
      $('relayConfirmUrl').textContent = origin;
      $('relayConfirm')._origin = origin;
      $('relayConfirm').hidden = false;
    }
  }

  // A ?keyUrl= link on the admin page is a request to repoint where the chat key comes from: ask first (https only).
  function applyUrlKeyUrl() {
    if (role !== 'admin' || !P.has('keyUrl')) return;
    const href = Core.normalizeKeyUrl(P.get('keyUrl'));
    if (!href) { S.notices.keyurl = { level: 'warn', text: 'The keyUrl in this URL was ignored: it must be a plain https:// address.' }; return; }
    if (href === S.settings.keyUrl) return;
    $('keyUrlConfirmHost').textContent = new URL(href).host;
    $('keyUrlConfirm')._href = href;
    $('keyUrlConfirm').hidden = false;
  }

  // v3: back from Kick's sign-in page (?code=&state=, or ?error=).
  function finishSignIn() {
    const url = S.settings.relayUrl;
    const c = url && (window.__chatqRelayOrigins || []).indexOf(url) !== -1 ? relaySource.client(url) : null;
    if (!c) { setNotice('relay', 'bad', 'Back from Kick sign-in, but no relay URL is set on this page.'); syncConnection(); return; }
    setNotice('relay', 'info', 'Finishing Kick sign-in...');
    c.handleRedirect().then(function (sess) {
      if (!sess) { setNotice('relay', 'bad', 'Kick sign-in did not finish. Please try again.'); syncConnection(); refreshRelayInfo(); return; }
      setNotice('relay', null);
      mutate(function (s) {
        s.settings.chatSource = 'relay';
        if (sess.user && sess.user.slug) s.settings.channel = Core.normalizeSlug(sess.user.slug) || s.settings.channel;
        s.settings.connected = true;
      });
      syncConnection(true);
      refreshRelayInfo();
    }, function (e) {
      setNotice('relay', 'bad', 'Kick sign-in failed: ' + Core.cleanText(e && (e.message || e.code) || 'error', 160));
      syncConnection();
    });
  }

  try { boot(); } catch (e) { console.error(e); }
})();
