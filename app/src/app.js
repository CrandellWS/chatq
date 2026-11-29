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
  const README_KEY_URL = 'README.md#kick-chat-key-when-it-rotates';
  const APP_VERSION = '3.0.0';
  const KEY_FETCH_TIMEOUT_MS = 10000; // optional key worker request
  const MOD_RATE_MS = 1000;         // each mod command at most once per second (per listening page)
  const CLEAR_ARM_MS = 10000;       // "!clear" must come twice within this window

  const Core = window.ChatQueueCore;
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
   * APP
   * ===================================================================== */
  const P = new URLSearchParams(location.search);
  const view = (P.get('view') || '').toLowerCase();
  let role = 'admin';
  if (P.has('selftest')) role = 'selftest';
  else if (view === 'remote') role = 'remote';
  else if (view === 'overlay' || P.get('admin') === 'false') role = 'overlay';
  const isHost = role === 'admin' || role === 'overlay'; // hosts listen to chat and own the list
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
    queue: Core.sanitizeQueue(null),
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

  const STORE_KEYS = ['settings', 'entries', 'picked', 'seen', 'draws', 'modlog'];
  // Loads everything through Core.migrate. If old (v1) or unreadable data was found, the original text is
  // copied once to chatqueue_backup_v1 and the upgraded v2 data is written back right away.
  function loadAll() {
    const raw = {};
    STORE_KEYS.forEach(function (k) { raw[k] = Store.read(k); });
    const m = Core.migrate(raw);
    S.settings = m.settings; S.queue = m.queue; S.draws = m.draws; S.modlog = m.modlog;
    const rep = m.report;
    if (rep.needsWrite) {
      if (Store.getRaw('backup_v1') === null) {
        const b = { at: Date.now(), versions: rep.versions };
        STORE_KEYS.forEach(function (k) { b[k] = Store.getRaw(k); });
        Store.set('backup_v1', b);
      }
      saveAll();
      S.notices.migrate = { level: rep.dropped ? 'warn' : 'info', text: 'Upgraded saved data to ChatQ v2 format (' + rep.kept + ' entries kept' +
        (rep.dropped ? ', ' + rep.dropped + ' unreadable item(s) dropped' : '') + '). The old data was copied to chatqueue_backup_v1.' };
    }
    if (rep.newer.length && !S.notices.newer) S.notices.newer = { level: 'warn', text: 'Saved data comes from a newer ChatQ version; this version reads what it can.' };
  }
  function saveAll() {
    Store.set('settings', S.settings);
    Store.set('entries', { v: SCHEMA, entries: S.queue.entries });
    Store.set('picked', { v: SCHEMA, id: S.queue.picked });
    Store.set('seen', { v: SCHEMA, ids: S.queue.seen });
    Store.set('draws', { v: SCHEMA, draws: S.draws.draws, banner: S.draws.banner });
    Store.set('modlog', { v: SCHEMA, lines: S.modlog.lines, clearArmedAt: S.modlog.clearArmedAt });
  }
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
    applyCmd(cmd);
  }

  function applyCmd(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    const now = Date.now();
    switch (cmd.op) {
      case 'done': mutate(function (s) { Core.markDone(s.queue, String(cmd.id), now); }); break;
      case 'remove': mutate(function (s) { Core.removeEntry(s.queue, String(cmd.id)); }); break;
      case 'clearAll': mutate(function (s) { Core.clearAll(s.queue); }); break;
      case 'clearDone': mutate(function (s) { Core.clearDone(s.queue); }); break;
      case 'pick': {
        const ok = mutate(function (s) { return Core.setPicked(s.queue, cmd.id == null ? null : String(cmd.id)); });
        if (ok && cmd.announce === true && cmd.id != null) {
          const picked = S.queue.entries.find(function (x) { return x.id === String(cmd.id); });
          if (picked) queueReply({ kind: 'picked', user: picked.user });
        }
        break;
      }
      case 'open': mutate(function (s) { s.settings.open = !!cmd.value; }); break;
      case 'add':
        mutate(function (s) { Core.addEntry(s.queue, s.settings, { user: cmd.user, text: cmd.text, id: cmd.id, manual: true }, now); });
        break;
      case 'settings': {
        const patch = cmd.patch && typeof cmd.patch === 'object' ? cmd.patch : {};
        mutate(function (s) {
          const merged = Object.assign({}, s.settings);
          ['command', 'maxEntries', 'textMode', 'overlayCount', 'theme', 'title', 'key', 'roomId', 'channel',
            'keyUrl', 'modCommands', 'drawCount', 'drawExclude', 'bannerSecs', 'chatSource', 'relayUrl', 'replies', 'replyTpl', 'replyClosed'].forEach(function (k) {
            if (Object.prototype.hasOwnProperty.call(patch, k)) merged[k] = patch[k];
          });
          // reject a join command that collides with a mod command while mod commands are on
          if (merged.modCommands && Core.modCollision(Core.normalizeCommand(merged.command) || '')) {
            if (Object.prototype.hasOwnProperty.call(patch, 'command')) merged.command = s.settings.command;
            else merged.modCommands = false;
          }
          s.settings = Core.sanitizeSettings(merged);
        });
        syncConnection();
        refreshRelayInfo();
        break;
      }
      case 'draw': runDraw('streamer'); break;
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
      if (!st.channel && !st.roomId && role === 'overlay') setNotice('conn', 'bad', 'No channel set. Add ?channel=yourname to this URL.');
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

  function onChat(ev) {
    if (ev.id) {
      if (seenLocal.has(ev.id)) return; // same message delivered twice to this tab
      seenLocal.add(ev.id);
      if (seenLocal.size > 2000) seenLocal.delete(seenLocal.values().next().value);
    }
    // Never react to ChatQ's own replies (by message id, marker, or broadcaster + same text).
    if (selfGuard.isOwn(ev)) return;
    if (S.settings.modCommands) {
      const word = Core.parseModCommand(ev.text, S.settings.command);
      if (word) { onModCommand(word, ev); return; } // a mod command is never also a join
    }
    const replying = ev.via === 'relay' && S.settings.replies;
    const msgId = ev.id ? ev.platform + ':' + ev.id : null;
    if (replying && S.settings.command.toLowerCase() !== POS_COMMAND && Core.matchCommand(ev.text, POS_COMMAND) !== null) {
      // !pos changes nothing; the shared "seen" list makes sure only one listening page answers it.
      const first = mutate(function (s) { return msgId ? Core.markSeen(s.queue, msgId) : true; });
      if (!first) return;
      const user = Core.cleanUser(ev.user);
      const inQueue = Core.openEntries(S.queue).some(function (e) { return e.user.toLowerCase() === user.toLowerCase(); });
      queueReply({ kind: inQueue ? 'pos' : 'notin', user: user });
      return;
    }
    const rest = Core.matchCommand(ev.text, S.settings.command);
    if (rest === null) return;
    const r = mutate(function (s) {
      return Core.addEntry(s.queue, s.settings, { user: ev.user, text: rest, msgId: msgId, badges: ev.badges }, Date.now());
    });
    if (!replying || !r) return;
    if (r.ok) queueReply({ kind: r.action === 'added' ? 'joined' : 'already', user: r.entry.user, text: r.entry.text });
    else if (r.reason === 'closed' && S.settings.replyClosed) queueReply({ kind: 'closed', user: Core.cleanUser(ev.user) });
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
      const open = Core.openEntries(S.queue);
      const key = String(item.user || '').toLowerCase();
      const i = open.findIndex(function (e) { return e.user.toLowerCase() === key; });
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
    let draw = false;
    mutate(function (s) {
      // same message id seen by the other listening page (admin + overlay) -> it already ran there
      if (msgId && !Core.markSeen(s.queue, msgId)) return;
      const now = Date.now();
      let line = '!' + word + ' by ' + by + ': ';
      if (word === 'next') {
        const first = Core.openEntries(s.queue)[0];
        if (first) { Core.markDone(s.queue, first.id, now); line += first.user + ' marked done'; } else line += 'queue is empty';
      } else if (word === 'clear') {
        const n = Core.openEntries(s.queue).length;
        if (s.modlog.clearArmedAt && now - s.modlog.clearArmedAt <= CLEAR_ARM_MS) {
          Core.clearOpen(s.queue); s.modlog.clearArmedAt = 0; line += 'cleared ' + n + ' open entries';
        } else {
          s.modlog.clearArmedAt = now; line += 'waiting for a second !clear within ' + (CLEAR_ARM_MS / 1000) + 's (' + n + ' open entries)';
        }
      } else if (word === 'open') { s.settings.open = true; line += 'queue opened'; }
      else if (word === 'close') { s.settings.open = false; line += 'queue closed'; }
      else if (word === 'draw') { draw = true; line += 'draw started'; }
      Core.addModLog(s.modlog, now, line);
    });
    if (draw) runDraw('!draw by ' + by);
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
  function runDraw(by) {
    if (drawBusy) return Promise.resolve(null);
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') { setNotice('draw', 'bad', 'This browser has no secure random generator (crypto.getRandomValues), so it cannot draw.'); return Promise.resolve(null); }
    drawBusy = true;
    loadAll();
    const st = S.settings;
    const pool = Core.drawPool(S.queue, st.drawExclude ? Core.previousWinners(S.draws) : []);
    if (!pool.length) {
      drawBusy = false;
      setNotice('draw', 'warn', Core.openEntries(S.queue).length ? 'Everyone open in the queue has already won (turn off "Exclude previous winners" or clear the history).' : 'Nobody in the queue to draw from.');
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
        count: st.drawCount, exclude: st.drawExclude, by: by,
        manual: pool.filter(function (p) { return p.entry.src === 'manual'; }).length,
        winners: res.winners.map(function (w) { return { user: pool[w.index].entry.user, key: w.key, index: w.index, k: w.k, counter: w.counter }; })
      };
      mutate(function (s) {
        Core.addDrawRecord(s.draws, rec);
        // highlight the first winner in the list (like Pick random; nobody is removed or marked done)
        const first = Core.openEntries(s.queue).find(function (e) { return Core.canonicalUser(e.user) === rec.winners[0].key; });
        if (first) Core.setPicked(s.queue, first.id);
      });
      setNotice('draw', null);
      queueReply({ kind: 'winner', users: rec.winners.map(function (w) { return w.user; }) });
      return rec;
    }).catch(function (e) {
      setNotice('draw', 'bad', e && e.message ? e.message : 'The draw failed.');
      return null;
    }).finally(function () { drawBusy = false; render(); }); // re-render: the button was drawn while busy
  }

  // ---------- BroadcastChannel: overlay (host) <-> remote panel in the same browser ----------
  function snapshot() {
    return { t: 'state', hostId: hostId, role: role, settings: S.settings, queue: { entries: S.queue.entries, picked: S.queue.picked },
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
        if (d.t === 'hello') broadcastState();
        else if (d.t === 'cmd') applyCmd(d.cmd);
        else if (d.t === 'reply') { const it = validReplyItem(d.item); if (it && isLeader && repliesEffective()) outbox.push(it); }
      } else if (role === 'remote' && d.t === 'state') {
        S.lastHostAt = Date.now();
        S.settings = Core.sanitizeSettings(d.settings);
        S.queue = Core.sanitizeQueue(d.queue);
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
    ['channel', 'cmd', 'text', 'max', 'room', 'key', 'keyUrl', 'mod'].forEach(function (k) { if (P.has(k)) pick[k] = P.get(k); });
    const sig = Object.keys(pick).length ? JSON.stringify(pick) : '';
    if (!sig || sig === S.settings.urlSig) return;
    mutate(function (s) {
      const m = Object.assign({}, s.settings, { urlSig: sig });
      if (pick.channel != null) { m.channel = pick.channel; m.connected = true; }
      if (pick.cmd != null) m.command = pick.cmd;
      if (pick.text != null) m.textMode = pick.text !== '0' && pick.text !== 'false';
      if (pick.max != null) m.maxEntries = pick.max;
      if (pick.room != null) { m.roomId = pick.room; m.connected = true; }
      if (pick.key != null) m.key = pick.key;
      if (pick.keyUrl != null) m.keyUrl = pick.keyUrl; // invalid (not https://) -> '' (off)
      if (pick.mod != null) m.modCommands = pick.mod === '1' || pick.mod === 'true';
      s.settings = Core.sanitizeSettings(m);
      if (pick.keyUrl && !s.settings.keyUrl) S.notices.keyurl = { level: 'warn', text: 'The keyUrl in this URL was ignored: it must be a plain https:// address.' };
      if (pick.mod != null && m.modCommands && !s.settings.modCommands) {
        S.notices.mod = { level: 'warn', text: 'Mod commands stay off: the join command ' + s.settings.command + ' is also a mod command word. Change the join command first.' };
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
    const done = el('button', 'btn small', 'Done'); done.type = 'button'; done.dataset.act = 'done';
    const rm = el('button', 'btn small danger', 'Remove'); rm.type = 'button'; rm.dataset.act = 'remove';
    acts.appendChild(done); acts.appendChild(rm);
    li.appendChild(acts);
    return li;
  }
  function updateRow(li, e, i, isDone) {
    const now = Date.now();
    li.querySelector('.pos').textContent = isDone ? String.fromCharCode(0x2713) : String(i + 1);
    const name = li.querySelector('.name'); if (name.textContent !== e.user) name.textContent = e.user;
    const userBox = li.querySelector('.user');
    const picked = !isDone && S.queue.picked === e.id;
    li.classList.toggle('picked', picked);
    let tag = userBox.querySelector('.tag');
    if (picked && !tag) { tag = el('span', 'tag', 'PICKED'); userBox.appendChild(tag); }
    if (!picked && tag) tag.remove();
    const t = li.querySelector('.text'); t.textContent = e.text; t.hidden = !e.text;
    li.querySelector('.meta').textContent = isDone ? 'done ' + Core.formatAgo(now - (e.doneAt || now)) + (e.doneAt && now - e.doneAt >= 60000 ? ' ago' : '')
      : 'joined ' + Core.formatAgo(now - e.joinedAt) + (now - e.joinedAt >= 60000 ? ' ago' : '') +
        (e.src === 'manual' ? ', added by hand' : '') + (e.badges && e.badges.length ? ', badges (unverified): ' + e.badges.join(' ') : '');
    const d = li.querySelector('[data-act="done"]');
    d.hidden = isDone;
    d.setAttribute('aria-label', 'Mark ' + e.user + ' done');
    li.querySelector('[data-act="remove"]').setAttribute('aria-label', 'Remove ' + e.user);
  }

  function overlayUrl() {
    const base = location.href.split(/[?#]/)[0];
    const q = new URLSearchParams();
    const st = S.settings;
    if (st.channel) q.set('channel', st.channel);
    if (st.roomId) q.set('room', st.roomId);
    if (st.command !== '!q') q.set('cmd', st.command);
    if (!st.textMode) q.set('text', '0');
    if (st.key) q.set('key', st.key);
    if (st.keyUrl) q.set('keyUrl', st.keyUrl);
    if (st.modCommands) q.set('mod', '1');
    if (st.chatSource === 'relay' && st.relayUrl) { q.set('src', 'relay'); q.set('relay', st.relayUrl); }
    q.set('admin', 'false'); q.set('bg', 'transparent');
    q.set('theme', st.theme); q.set('rows', String(st.overlayCount));
    if (st.title !== 'Queue') q.set('title', st.title);
    return base + '?' + q.toString();
  }
  function remoteUrl() {
    return location.href.split(/[?#]/)[0] + '?view=remote&theme=' + S.settings.theme;
  }

  function fmtTime(t) { const d = new Date(t); return isNaN(d.getTime()) || !t ? '?' : d.toLocaleString(); }
  function latestDraw() { const d = S.draws.draws; return d.length ? d[d.length - 1] : null; }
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
      box.appendChild(el('div', 'hint', 'Last draw, ' + fmtTime(rec.at) + (rec.by ? ' (' + rec.by + ')' : '')));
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
      li.appendChild(el('span', 'hm', fmtTime(d.at) + ', ' + d.size + ' entries, seed ' + d.seed.slice(0, 8) + (d.users ? '' : ', list not stored')));
      const b = el('button', 'btn small', 'Verify'); b.type = 'button'; b.dataset.verify = d.id;
      b.setAttribute('aria-label', 'Verify the draw from ' + fmtTime(d.at));
      li.appendChild(b);
      list.appendChild(li);
    });
    const busy = drawBusy;
    $('drawBtn').disabled = busy;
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

  function renderAdmin() {
    const st = S.settings, q = S.queue;
    const open = Core.openEntries(q), done = Core.doneEntries(q).slice().reverse();
    const connected = role === 'remote' ? S.remoteConnected : !!(source && source.target);
    const ci = $('channelInput');
    if (document.activeElement !== ci) ci.value = st.channel;
    const typed = Core.normalizeSlug(ci.value);
    $('connectBtn').textContent = connected && (!typed || typed === st.channel) ? 'Disconnect' : 'Connect';
    const ot = $('openToggle');
    ot.setAttribute('aria-pressed', String(st.open));
    ot.textContent = st.open ? 'Queue OPEN' : 'Queue CLOSED';
    ot.title = st.open ? 'Click to close the queue (new joins are ignored)' : 'Click to open the queue';
    $('openCount').textContent = String(open.length);
    $('doneCount').textContent = String(done.length);
    $('emptyMsg').hidden = open.length > 0;
    $('cmdHint').textContent = (st.open ? 'Open. ' : 'Closed: new joins are ignored. ') + 'Viewers type ' + st.command +
      (st.textMode ? ' plus anything (or just ' + st.command + ')' : '') + ' in chat to join. One spot per viewer.';
    $('cmdShow2').textContent = st.command;
    renderKeyed($('list'), open, buildRow, function (li, e, i) { updateRow(li, e, i, false); }, false);
    renderKeyed($('doneList'), done, buildRow, function (li, e, i) { updateRow(li, e, i, true); }, false);
    // settings (don't clobber a field the user is typing in)
    const fields = { setCommand: st.command, setTitle: st.title, setMax: String(st.maxEntries), setRows: String(st.overlayCount), setTheme: st.theme, setRoom: st.roomId, setKey: st.key,
      setKeyUrl: st.keyUrl, setDrawCount: String(st.drawCount), setBannerSecs: String(st.bannerSecs) };
    Object.keys(fields).forEach(function (id) { const n = $(id); if (document.activeElement !== n) n.value = fields[id]; });
    $('setTextMode').checked = st.textMode;
    $('setMod').checked = st.modCommands;
    $('setDrawExclude').checked = st.drawExclude;
    $('overlayUrl').value = overlayUrl();
    $('remoteUrl').value = remoteUrl();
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

  function renderOverlay() {
    const st = S.settings, q = S.queue;
    const rows = Core.sanitizeSettings({ overlayCount: P.get('rows') || st.overlayCount }).overlayCount;
    const open = Core.openEntries(q);
    const shown = open.slice(0, rows);
    const ov = $('overlay');
    ov.style.setProperty('--rows', String(rows));
    $('ovTitle').textContent = P.get('title') ? Core.cleanText(P.get('title'), 40) : st.title;
    const s = $('ovState'); s.textContent = st.open ? 'OPEN' : 'CLOSED'; s.classList.toggle('closed', !st.open);
    $('ovHint').textContent = st.open ? 'type ' + st.command + ' to join' : '';
    renderKeyed($('ovList'), shown, function (e) {
      const li = el('li', 'ov-row'); li.dataset.id = e.id;
      li.appendChild(el('span', 'pos')); li.appendChild(el('span', 'user'));
      const t = el('span', 'text'); t.dir = 'auto'; li.appendChild(t);
      return li;
    }, function (li, e, i) {
      li.querySelector('.pos').textContent = String(i + 1);
      li.querySelector('.user').textContent = e.user;
      li.querySelector('.text').textContent = e.text;
      li.classList.toggle('picked', q.picked === e.id);
    }, true);
    const more = open.length - shown.length;
    $('ovMore').hidden = more <= 0;
    $('ovMore').textContent = '+' + more + ' more';
    // Only show problems on stream, compactly; nothing when all is well.
    const bad = Object.keys(S.notices).map(function (k) { return S.notices[k]; }).filter(function (n) { return n && n.level === 'bad'; })[0];
    $('ovErr').hidden = !bad;
    $('ovErr').textContent = bad ? 'ChatQ: ' + bad.text : '';
    // winner banner (text only; names are set with textContent like everything else)
    const bv = bannerVisible(Date.now());
    $('ovBanner').hidden = !bv;
    clearTimeout(renderOverlay._hide);
    if (bv) {
      const w = bv.rec.winners;
      $('ovbLabel').textContent = w.length > 1 ? 'WINNERS' : 'WINNER';
      $('ovbNames').textContent = w.slice(0, 5).map(function (x) { return x.user; }).join(', ') + (w.length > 5 ? ' +' + (w.length - 5) : '');
      const dot = ' ' + String.fromCharCode(0xB7) + ' ';
      $('ovbFp').textContent = 'seed ' + bv.rec.seed.slice(0, 8) + dot + 'list ' + bv.rec.listHash.slice(0, 8) + dot + bv.rec.size + ' entries';
      if (bv.hideAt) renderOverlay._hide = setTimeout(render, Math.max(50, bv.hideAt - Date.now() + 20));
    }
  }

  let renderQueued = false;
  function render() {
    if (renderQueued) return;
    renderQueued = true;
    // microtask batching keeps rapid changes cheap
    Promise.resolve().then(function () {
      renderQueued = false;
      applyTheme();
      if (role === 'overlay') renderOverlay(); else if (role === 'admin' || role === 'remote') renderAdmin();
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
    $('openToggle').addEventListener('click', function () { act({ op: 'open', value: !S.settings.open }); });
    $('pickBtn').addEventListener('click', function () {
      const id = Core.pickRandomId(S.queue, Math.random);
      if (!id) { setNotice('pick', 'info', 'Nobody to pick yet.'); setTimeout(function () { setNotice('pick', null); }, 3000); return; }
      act({ op: 'pick', id: id, announce: true });
      const e = S.queue.entries.find(function (x) { return x.id === id; });
      if (e) { setNotice('pick', 'info', 'Picked: ' + e.user); setTimeout(function () { setNotice('pick', null); }, 5000); }
      setTimeout(function () { const li = $('list').querySelector('.picked'); if (li && li.scrollIntoView) li.scrollIntoView({ block: 'nearest' }); }, 100);
    });
    $('clearAllBtn').addEventListener('click', function (e) {
      confirmTwice(e.currentTarget, 'Clear all', 'Tap again to clear ALL', function () { act({ op: 'clearAll' }); });
    });
    $('clearDoneBtn').addEventListener('click', function (e) {
      confirmTwice(e.currentTarget, 'Clear done', 'Tap again to clear done', function () { act({ op: 'clearDone' }); });
    });
    function rowClick(e) {
      const b = e.target.closest('button[data-act]'); if (!b) return;
      const li = b.closest('li[data-id]'); if (!li) return;
      act({ op: b.dataset.act, id: li.dataset.id });
    }
    $('list').addEventListener('click', rowClick);
    $('doneList').addEventListener('click', rowClick);
    $('addForm').addEventListener('submit', function (e) {
      e.preventDefault();
      const u = $('addUser').value.trim(); if (!u) { $('addUser').focus(); return; }
      act({ op: 'add', user: u, text: $('addText').value, id: Core.genId() });
      $('addUser').value = ''; $('addText').value = ''; $('addUser').focus();
    });
    $('setCommand').addEventListener('change', function (e) {
      const c = Core.normalizeCommand(e.target.value);
      if (c && S.settings.modCommands && Core.modCollision(c)) {
        $('setCommandErr').textContent = c + ' is a mod command word while mod commands are on. Pick another join command or turn mod commands off.';
        return;
      }
      $('setCommandErr').textContent = c ? '' : 'Use ! plus 1 to 24 characters, no spaces (for example !q, !sr, !join).';
      if (c) act({ op: 'settings', patch: { command: c } });
    });
    $('setTitle').addEventListener('change', function (e) { act({ op: 'settings', patch: { title: e.target.value } }); });
    $('setMax').addEventListener('change', function (e) { act({ op: 'settings', patch: { maxEntries: e.target.value } }); });
    $('setRows').addEventListener('change', function (e) { act({ op: 'settings', patch: { overlayCount: e.target.value } }); });
    $('setTheme').addEventListener('change', function (e) { act({ op: 'settings', patch: { theme: e.target.value } }); });
    $('setTextMode').addEventListener('change', function (e) { act({ op: 'settings', patch: { textMode: e.target.checked } }); });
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
      if (on && Core.modCollision(S.settings.command)) {
        e.target.checked = false;
        $('setModErr').textContent = 'Your join command ' + S.settings.command + ' is also a mod command word. Change the join command first.';
        return;
      }
      $('setModErr').textContent = '';
      act({ op: 'settings', patch: { modCommands: on } });
    });
    $('setDrawCount').addEventListener('change', function (e) { act({ op: 'settings', patch: { drawCount: e.target.value } }); });
    $('setBannerSecs').addEventListener('change', function (e) { act({ op: 'settings', patch: { bannerSecs: e.target.value } }); });
    $('setDrawExclude').addEventListener('change', function (e) { act({ op: 'settings', patch: { drawExclude: e.target.checked } }); });
    $('drawBtn').addEventListener('click', function () { act({ op: 'draw' }); render(); });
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
    $('csvEntriesBtn').addEventListener('click', function () { downloadCsv('chatq-entries', Core.entriesCsv(S.queue)); });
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
    t('migrate: v1 settings blob -> v2, every v1 value kept, new fields get defaults', function () {
      const m = Core.migrate({ settings: clone(V1_SETTINGS) }); const s = m.settings;
      return eq([s.v, s.channel, s.command, s.open, s.maxEntries, s.textMode, s.overlayCount, s.theme, s.title, s.key, s.roomId, s.connected, s.urlSig, s.keyUrl, s.modCommands, s.drawCount, s.drawExclude, s.bannerSecs, m.report.versions.settings, m.report.needsWrite],
        [2, 'testchan', '!sr', false, 120, false, 6, 'light', 'Songs', 'ABCDEFGH12345678', '4242', true, '{"channel":"testchan"}', '', false, 1, true, 60, 1, true]);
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
      const m = Core.migrate({}); return eq([m.queue.entries.length, m.settings.v, m.report.needsWrite, m.draws.draws.length], [0, 2, false, 0]);
    });
    t('migrate: v2 data round-trips unchanged (idempotent, no rewrite)', function () {
      const a = Core.migrate({ settings: clone(V1_SETTINGS), entries: clone(V1_ENTRIES), picked: 'm_kick:1', seen: ['kick:1'] });
      const saved = clone({ settings: a.settings, entries: { v: 2, entries: a.queue.entries }, picked: { v: 2, id: a.queue.picked }, seen: { v: 2, ids: a.queue.seen }, draws: { v: 2, draws: [], banner: null }, modlog: { v: 2, lines: [], clearArmedAt: 0 } });
      const b = Core.migrate(saved);
      return eq([b.report.needsWrite, b.report.upgraded, JSON.stringify(b.queue) === JSON.stringify(a.queue), JSON.stringify(b.settings) === JSON.stringify(a.settings)], [false, [], true, true]);
    });
    t('migrate: entries wrapper without v is read as v1; newer version read best-effort, not rewritten', function () {
      const a = Core.migrate({ entries: { entries: clone(V1_ENTRIES) } });
      const b = Core.migrate({ entries: { v: 3, entries: clone(V1_ENTRIES) } });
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
      return eq(l, '"2026-01-02T00:00:00.000Z","' + SEED + '","' + LIST_HASH + '","5","1","yes","\'-Dave","3","0","!draw by @mod","yes","alice\nbob\ncarol\ndave\neve"');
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
      const want = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https://kick.com wss://ws-us2.pusher.com" + (x.length ? ' ' + x.join(' ') : '') + "; img-src data:; base-uri 'none'; form-action 'none'";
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
    if (role === 'overlay') {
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
      if (role === 'overlay' && !S.settings.channel && !S.settings.roomId) setNotice('conn', 'bad', 'No channel set. Add ?channel=yourname to this URL.');
      if (P.has('code') || P.has('error')) finishSignIn(); else syncConnection();
      refreshRelayInfo();
      setInterval(broadcastState, 10000);
    }
    render();
  }

  // v3: ?relay= and ?src= from the URL. The OBS overlay takes them as given (it cannot sign in by itself and a
  // session is only ever used with the relay that created it). The main page asks before switching relays.
  function applyUrlRelay() {
    const raw = P.get('relay');
    const origin = raw ? Core.normalizeRelayUrl(raw) : null;
    if (role === 'overlay') {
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
