'use strict';
/* =====================================================================
 * REPLIES: pure logic for "Reply in chat" (no DOM, no network).
 * Inlined into index.html as <script id="chatq-replies">; unit tested in Node.
 *
 * Safety rules implemented here (all of them apply to every reply):
 *  - templates use only {user} {pos} {count} {text};
 *  - viewer text echoed into a reply is neutralised: leading "!" "/" "\" "."
 *    and "@" are removed from {text} and {user}, control characters and
 *    newlines are stripped, so a viewer can never make the bot issue a command;
 *  - the final message is one line, at most 500 characters, and never starts
 *    with "!" or "/" (so even an odd template cannot issue a command);
 *  - a marker (U+2060 WORD JOINER) is appended so ChatQ can recognise its own
 *    messages; own messages are also recognised by message id and by text;
 *  - the outbox is a token bucket (default: burst 5, then 1 per 2 s), holds at
 *    most 20 replies (oldest dropped first), coalesces position replies (one
 *    per viewer; several viewers are combined into one message), and pauses on
 *    a 429 for the Retry-After time.
 * ===================================================================== */
(function (root) {
  const MAX_CHARS = 500;
  const MAX_TEMPLATE = 300;
  const MARKER = '⁠';
  const PLACEHOLDERS = ['user', 'pos', 'count', 'text', 'lane'];
  const DEFAULT_TEMPLATES = Object.freeze({
    joined: "@{user} you're #{pos} in the queue",
    already: "@{user} you're already #{pos} in the queue",
    pos: "@{user} you're #{pos} of {count} in the queue",
    notin: "@{user} you're not in the queue",
    picked: "@{user} you're up!",
    winner: 'Winner: @{user}',
    closed: '@{user} the queue is closed right now'
  });
  const KINDS = Object.keys(DEFAULT_TEMPLATES);
  // Position replies: rendered at SEND time with the current position, one per viewer, combinable.
  const POSITION_KINDS = ['joined', 'already', 'pos'];

  // C0/C1 controls, zero-width, line/paragraph separators, bidi overrides/isolates, BOM, and the marker itself.
  const STRIP_RE = new RegExp('[' + [[0x00, 0x1F], [0x7F, 0x9F], [0x200B, 0x200F], [0x2028, 0x202E], [0x2060, 0x2069], [0xFEFF, 0xFEFF]]
    .map(function (r) { return String.fromCharCode(r[0]) + '-' + String.fromCharCode(r[1]); }).join('') + ']', 'g');

  function oneLine(s) {
    return String(s == null ? '' : s).replace(STRIP_RE, ' ').replace(/\s+/g, ' ').trim();
  }
  function capChars(s, max) {
    const cps = Array.from(s);
    return cps.length > max ? cps.slice(0, max).join('') : s;
  }
  // Leading command characters are removed (repeatedly, with any spaces between them).
  function stripLeadingCommand(s) {
    let t = s;
    for (let i = 0; i < 50; i++) {
      const n = t.replace(/^[\s!/\\.]+/, '');
      if (n === t) break;
      t = n;
    }
    return t;
  }
  /** Viewer text echoed into a reply ({text}). */
  function neutralizeText(s, max) {
    let t = oneLine(s);
    t = t.replace(/\[emote:\d+:([^\]]*)\]/g, function (m, name) { return name ? ' ' + name + ' ' : ' '; });
    t = t.replace(/@/g, ''); // no mentions of third parties through echoed text
    t = oneLine(t);
    t = stripLeadingCommand(t);
    return capChars(t, max == null ? 120 : max);
  }
  /** A username echoed into a reply ({user}). Kick names are [A-Za-z0-9_]; anything else is dropped. */
  function neutralizeUser(s) {
    const t = stripLeadingCommand(oneLine(s).replace(/@/g, ''));
    const safe = t.replace(/[^A-Za-z0-9_\-.]/g, '');
    return capChars(stripLeadingCommand(safe), 40);
  }
  /** Template set by the streamer: one line, capped, never starting with a command character. */
  function sanitizeTemplate(t) {
    return capChars(stripLeadingCommand(oneLine(t)), MAX_TEMPLATE);
  }
  function sanitizeTemplates(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    KINDS.forEach(function (k) { out[k] = typeof r[k] === 'string' ? sanitizeTemplate(r[k]) : DEFAULT_TEMPLATES[k]; });
    return out;
  }
  /** Fills {user} {pos} {count} {text}; unknown {words} are left as typed. */
  function fill(tpl, vars) {
    const v = vars || {};
    return String(tpl).replace(/\{(user|pos|count|text|lane)\}/g, function (m, k) {
      if (k === 'lane') return neutralizeText(v.lane, 24);
      if (k === 'user') {
        // Several winners: "a, @b, @c" (each name neutralised on its own).
        if (Array.isArray(v.users)) return v.users.slice(0, 20).map(neutralizeUser).filter(Boolean).join(', @');
        return neutralizeUser(v.user);
      }
      if (k === 'text') return neutralizeText(v.text);
      const n = Number(v[k]);
      return Number.isFinite(n) ? String(Math.floor(n)) : '';
    });
  }
  /** Final message: one line, <= 500 chars INCLUDING the marker, never a command. Returns null if empty. */
  function finalize(msg) {
    let t = stripLeadingCommand(oneLine(msg));
    t = capChars(t, MAX_CHARS - 1).trim();
    if (!t) return null;
    return t + MARKER;
  }
  // vars.lane is set ONLY when the streamer has more than one lane: then the lane is named, either where the template
  // says {lane} or, if it does not, as a " (Name)" suffix. With one lane nothing about lanes ever shows.
  function render(tpl, vars) {
    const t = sanitizeTemplate(tpl || '');
    if (!t) return null;
    const lane = vars && vars.lane ? neutralizeText(vars.lane, 24) : '';
    let out = fill(t, vars);
    if (lane && t.indexOf('{lane}') === -1) out = oneLine(out) + ' (' + lane + ')';
    return finalize(out);
  }
  /** Several position replies in one message: "@a #1, @b #4 (5 in the queue)". Returns {text, used}. */
  function renderCombined(parts, count, lane) {
    const used = [];
    let body = '';
    const ln = lane ? neutralizeText(lane, 24) : '';
    const tail = ' (' + Math.max(0, Math.floor(Number(count) || 0)) + ' in the queue' + (ln ? ', ' + ln : '') + ')';
    for (let i = 0; i < parts.length; i++) {
      const u = neutralizeUser(parts[i].user);
      if (!u) { used.push(parts[i]); continue; } // nothing to say for this one: consume it
      const piece = '@' + u + ' #' + Math.floor(Number(parts[i].pos) || 0);
      const next = body ? body + ', ' + piece : piece;
      if (Array.from(next + tail).length > MAX_CHARS - 1) break;
      body = next; used.push(parts[i]);
    }
    return { text: body ? finalize(body + tail) : null, used: used };
  }
  function normalizeForCompare(s) { return oneLine(s).toLowerCase(); }

  /**
   * Recognises ChatQ's own messages so it never replies to itself:
   *  1. the message id Kick returned for a send;
   *  2. the marker at the end of the text (if Kick keeps it: UNVERIFIED);
   *  3. a message from the broadcaster account whose text equals a recent send.
   */
  function createSelfGuard(opts) {
    const o = opts || {};
    const now = o.now || Date.now;
    const ttl = o.ttlMs || 10 * 60 * 1000;
    const ids = new Map();
    const texts = [];
    function prune() {
      const t = now();
      ids.forEach(function (at, id) { if (t - at > ttl) ids.delete(id); });
      while (texts.length && (t - texts[0].at > ttl || texts.length > 100)) texts.shift();
    }
    return {
      noteSent: function (text, id) {
        prune();
        if (typeof id === 'string' && id) ids.set(id, now());
        if (typeof text === 'string') texts.push({ at: now(), t: normalizeForCompare(text) });
      },
      isOwn: function (ev) {
        if (!ev) return false;
        prune();
        if (typeof ev.id === 'string' && ids.has(ev.id)) return true;
        const text = typeof ev.text === 'string' ? ev.text : '';
        if (text.indexOf(MARKER) !== -1) return true;
        const fromBroadcaster = ev.badges && (Array.isArray(ev.badges) ? ev.badges.indexOf('broadcaster') !== -1 : ev.badges.broadcaster === true);
        if (fromBroadcaster) {
          const n = normalizeForCompare(text);
          for (let i = 0; i < texts.length; i++) if (texts[i].t === n) return true;
        }
        return false;
      },
      get size() { return ids.size; }
    };
  }

  /**
   * Rate-limited outbox.
   *   send(text) -> Promise<{messageId?}>   (rejects with {code, retryAfter?})
   *   resolve(item) -> {pos, count} | null  current position for a position reply (null = not in queue: drop)
   *   templates() -> current templates
   * Items: {kind, user, text?, users?}. Position kinds are coalesced per viewer (newest wins).
   */
  function createOutbox(opts) {
    const o = opts || {};
    const now = o.now || Date.now;
    const setT = o.setTimer || function (fn, ms) { return setTimeout(fn, ms); };
    const clearT = o.clearTimer || function (h) { clearTimeout(h); };
    const intervalMs = o.intervalMs || 2000;
    const burst = o.burst || 5;
    const cap = o.cap || 20;
    const q = [];
    let tokens = burst;
    let last = now();
    let pausedUntil = 0;
    let inflight = false;
    let timer = null;
    let stopped = false;
    const stats = { queued: 0, sent: 0, dropped: 0, coalesced: 0, failed: 0, skipped: 0 };
    const log = [];
    function note(kind, text) {
      log.push({ at: now(), kind: kind, text: String(text || '').slice(0, 200) });
      if (log.length > 30) log.shift();
      if (o.onLog) { try { o.onLog(log[log.length - 1]); } catch (e) { /* ignore */ } }
    }
    function refill() {
      const t = now();
      tokens = Math.min(burst, tokens + (t - last) / intervalMs);
      last = t;
    }
    function key(item) { return String(item.user || '').toLowerCase() + '|' + String(item.lane || ''); }
    function push(item) {
      if (stopped || !item || KINDS.indexOf(item.kind) === -1) return false;
      if (POSITION_KINDS.indexOf(item.kind) !== -1) {
        for (let i = 0; i < q.length; i++) {
          if (POSITION_KINDS.indexOf(q[i].kind) !== -1 && key(q[i]) === key(item)) {
            q.splice(i, 1); stats.coalesced++; break; // newest position reply for this viewer wins
          }
        }
      }
      q.push(item); stats.queued++;
      while (q.length > cap) { const d = q.shift(); stats.dropped++; note('dropped', d.kind + ' ' + (d.user || '')); }
      pump();
      return true;
    }
    function build() {
      // Returns {text, items} for the next message, or null when nothing sendable is queued.
      const tpls = o.templates ? o.templates() : DEFAULT_TEMPLATES;
      while (q.length) {
        const first = q[0];
        if (POSITION_KINDS.indexOf(first.kind) === -1) {
          q.shift();
          const vars = { user: first.user, text: first.text, count: first.count, pos: first.pos, lane: first.laneName };
          if (Array.isArray(first.users)) vars.users = first.users;
          const text = render(tpls[first.kind], vars);
          if (text) return { text: text, items: [first] };
          stats.skipped++; continue;
        }
        // Position replies: resolve now; combine every queued position reply that is still valid.
        // (one lane at a time: replies for different lanes are never merged into one message)
        const group = [];
        for (let i = 0; i < q.length; i++) if (POSITION_KINDS.indexOf(q[i].kind) !== -1 && String(q[i].lane || '') === String(first.lane || '')) group.push(q[i]);
        const live = [];
        group.forEach(function (it) {
          const r = o.resolve ? o.resolve(it) : null;
          if (r && r.pos > 0) live.push({ item: it, user: it.user, pos: r.pos, count: r.count });
          else { q.splice(q.indexOf(it), 1); stats.skipped++; }
        });
        if (!live.length) continue;
        if (live.length === 1) {
          const one = live[0];
          q.splice(q.indexOf(one.item), 1);
          const text = render(tpls[one.item.kind], { user: one.user, pos: one.pos, count: one.count, text: one.item.text, lane: one.item.laneName });
          if (text) return { text: text, items: [one.item] };
          stats.skipped++; continue;
        }
        const comb = renderCombined(live, live[0].count, live[0].item.laneName);
        comb.used.forEach(function (p) { q.splice(q.indexOf(p.item), 1); });
        if (comb.text) { stats.coalesced += comb.used.length - 1; return { text: comb.text, items: comb.used.map(function (p) { return p.item; }) }; }
      }
      return null;
    }
    function schedule(ms) {
      if (timer !== null || stopped) return;
      timer = setT(function () { timer = null; pump(); }, Math.max(10, Math.ceil(ms)));
    }
    function pump() {
      if (stopped || inflight || !q.length) return;
      const t = now();
      if (t < pausedUntil) { schedule(pausedUntil - t); return; }
      refill();
      if (tokens < 1) { schedule((1 - tokens) * intervalMs); return; }
      const msg = build();
      if (!msg) return;
      tokens -= 1;
      inflight = true;
      let p;
      try { p = Promise.resolve(o.send(msg.text)); } catch (e) { p = Promise.reject(e); }
      p.then(function (res) {
        stats.sent++;
        if (o.onSent) { try { o.onSent(msg.text, res && res.messageId ? res.messageId : null); } catch (e) { /* ignore */ } }
        note('sent', msg.text);
      }, function (e) {
        stats.failed++;
        const code = e && e.code ? e.code : 'send_failed';
        if (code === 'rate_limited') {
          const ra = Number(e.retryAfter);
          pausedUntil = now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 10000);
          tokens = 0;
        }
        note('failed', code + ': ' + msg.text);
        if (o.onError) { try { o.onError(code, e); } catch (x) { /* ignore */ } }
      }).then(function () {
        inflight = false;
        pump();
      });
    }
    return {
      push: push,
      stop: function () { stopped = true; q.length = 0; if (timer !== null) { clearT(timer); timer = null; } },
      start: function () { stopped = false; },
      clear: function () { q.length = 0; },
      get size() { return q.length; },
      get stats() { return Object.assign({}, stats); },
      get log() { return log.slice(); },
      get stopped() { return stopped; }
    };
  }

  root.ChatQReplies = Object.freeze({
    MAX_CHARS: MAX_CHARS, MARKER: MARKER, PLACEHOLDERS: PLACEHOLDERS, DEFAULT_TEMPLATES: DEFAULT_TEMPLATES, KINDS: KINDS,
    POSITION_KINDS: POSITION_KINDS, oneLine: oneLine, neutralizeText: neutralizeText, neutralizeUser: neutralizeUser,
    sanitizeTemplate: sanitizeTemplate, sanitizeTemplates: sanitizeTemplates, fill: fill, finalize: finalize, render: render,
    renderCombined: renderCombined, createSelfGuard: createSelfGuard, createOutbox: createOutbox
  });
})(typeof window !== 'undefined' ? window : globalThis);
