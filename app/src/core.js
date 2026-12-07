'use strict';
/* =====================================================================
 * LEARNER'S TOUR (read this first; the full guide is learn.html)
 *
 * This file is the RULES of ChatQ. It has no screen and no network: you give a function some text or a queue, it gives
 * you an answer. That makes it easy to read and easy to test.
 *
 * The trip a chat message takes through this file:
 *   1. routeCommand(settings, "!sr Queen - Halo")  -> which lane is this for, and what text came after the command?
 *        (it uses matchCommand(), the little "does the message start with this command?" check)
 *   2. addEntry(queue, lane, { user, text }, now)  -> apply that lane's rules and add the request, or refuse it.
 *        - normal lanes ("text"):  one open spot per viewer, a new message replaces their old text
 *        - "youtube" lanes:       the text must be a video id (addVideo)
 *        - "songs" lanes:         free text "artist - title" with a per-viewer limit and a cooldown (addSong)
 *   3. the page (app.js) saves the queue and redraws.
 *
 * Words you will see:
 *   lane   = one queue with its own command (!q, !sr, !yt). Settings hold a list of lanes.
 *   entry  = one request in a queue: { user, text, joinedAt, status: 'open' | 'done', ... }
 *   sanitize*() = "take whatever came out of storage or chat and make it safe and valid". Chat text and usernames are
 *                 UNTRUSTED, so they always pass through cleanText()/cleanUser() before they are stored.
 * ===================================================================== */
/* =====================================================================
 * CORE: pure functions (no DOM, no network). Inlined into index.html as
 * <script id="chatq-core">. Unit tested by ?selftest=1 and in Node.
 * (From ChatQ v2; unchanged except that the constants it needs live here.)
 * ===================================================================== */
(function (root) {
  const MAX_TEXT = 200;             // characters kept per entry
  const MAX_ENTRIES_CAP = 500;      // hard cap on open entries
  const DONE_KEEP = 200;            // done entries kept for the "Done" section
  const SEEN_KEEP = 300;            // chat message ids remembered for de-duplication
  const SCHEMA = 3;                 // storage schema version (v1 bare values; v2 one queue; v3 lanes)
  const MAX_LANES = 8;              // lanes per install
  const DEFAULT_LANE_ID = 'main';   // id of the lane every install starts with (and that old data migrates into)
  const VID_RE = /^[A-Za-z0-9_-]{11}$/; // a YouTube video id, syntax only
  const MODLOG_KEEP = 20;           // mod command log lines kept
  const BADGES_MAX = 8;             // badges kept per chat event / entry
  const DRAW_MAX_WINNERS = 20;      // winners per draw
  const DRAW_KEEP = 100;            // draw records kept in history
  const DRAW_USERS_KEEP = 20;       // newest records that keep their full entry list (for re-verification)
  const DRAW_TAG = 'chatq-draw';    // domain tag in the draw hash input (see README "Verify a draw")
  const Core = (function () {
    const DEFAULT_SETTINGS = {
      v: SCHEMA, channel: '', command: '!q', open: true, maxEntries: MAX_ENTRIES_CAP, textMode: true,
      overlayCount: 8, theme: 'dark', title: 'Queue', key: '', roomId: '', connected: false, urlSig: '',
      // new in v2
      keyUrl: '', modCommands: false, drawCount: 1, drawExclude: true, bannerSecs: 60,
      // new in v3: optional "Sign in with Kick" relay and replies (replies are always OFF by default)
      chatSource: 'pusher', relayUrl: '', replies: false, replyTpl: null, replyClosed: false,
      // new in v3.1: lanes. command/open/maxEntries/textMode/title above are read-only mirrors of the FIRST lane.
      lanes: null,
      // new in v3.2: the optional "!song" chat command that pops the Now Playing card (display only: it never posts in chat)
      // and how many seconds the card stays up. '' = off.
      nowCmd: '', nowSecs: 8,
      // new in v3.3: the streamer's OWN free Jamendo client_id for the Jamendo lane. Stored in this browser only, never in a URL,
      // never exported, never part of the code.
      jamendoId: ''
    };
    // Mod command words are fixed (the "!" prefix is the same as the join command's, which always starts with "!").
    const MOD_WORDS = ['next', 'clear', 'open', 'close', 'draw'];

    function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'); }

    // Returns a valid command ("!xyz") or null. A missing leading "!" is added.
    function normalizeCommand(input) {
      let c = String(input == null ? '' : input).trim();
      if (c && c[0] !== '!') c = '!' + c;
      return /^![^\s]{1,24}$/.test(c) ? c : null;
    }

    // THE command check. If `message` (trimmed) starts with `command` followed by whitespace or the end, return the rest
    // (trimmed, possibly ''). Otherwise null. Case-insensitive: matchCommand('!SR Halo', '!sr') gives 'Halo', and
    // matchCommand('!sry', '!sr') gives null (so "!q" never swallows "!queue"). Regex characters in the command are escaped.
    function matchCommand(message, command) {
      const t = String(message == null ? '' : message).trim();
      const re = new RegExp('^' + escapeRegExp(command) + '(?:\\s|$)', 'i');
      if (!re.test(t)) return null;
      return t.slice(command.length).trim();
    }

    // Kick emotes arrive as [emote:123:Name]; keep the name as plain text. Strip control and
    // bidi-override characters (RTL text itself is kept), collapse whitespace, cap length.
    // Control chars (C0/C1), zero-width space, line/paragraph separators, bidi overrides/isolates, BOM.
    // Built from code points so the source stays plain ASCII.
    const STRIP_RE = new RegExp('[' + [[0x00, 0x1F], [0x7F, 0x9F], [0x200B, 0x200B], [0x2028, 0x2029], [0x202A, 0x202E], [0x2066, 0x2069], [0xFEFF, 0xFEFF]]
      .map(function (r) { return String.fromCharCode(r[0]) + '-' + String.fromCharCode(r[1]); }).join('') + ']', 'g');
    const ELLIPSIS = String.fromCharCode(0x2026);
    function cleanText(s, max) {
      let t = String(s == null ? '' : s);
      t = t.replace(/\[emote:\d+:([^\]]*)\]/g, function (m, name) { return name ? ' ' + name + ' ' : ' '; });
      t = t.replace(STRIP_RE, ' ');
      t = t.replace(/\s+/g, ' ').trim();
      const cps = Array.from(t);
      if (cps.length > max) t = cps.slice(0, Math.max(1, max - 1)).join('').trimEnd() + ELLIPSIS;
      return t;
    }
    // Invisible / formatting characters that make two different strings look like the same name (zero-width joiners, soft
    // hyphen, word joiner, Hangul fillers, variation selectors, combining grapheme joiner, Mongolian vowel separator, tag chars).
    const INVISIBLE_RE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u3164\uFE00-\uFE0F\uFFA0]|\uDB40[\uDC00-\uDFFF]/gu;
    function cleanUser(u) { return cleanText(String(u == null ? '' : u).replace(INVISIBLE_RE, ''), 40) || '(unknown)'; }
    // A few Cyrillic / Greek letters that look like Latin ones. Not a full confusables table: it covers the cheap tricks.
    const CONFUSABLE = { '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0443': 'y', '\u0456': 'i', '\u0458': 'j',
      '\u0455': 's', '\u04CF': 'l', '\u0501': 'd', '\u051B': 'q', '\u051D': 'w', '\u03BF': 'o', '\u03B1': 'a', '\u03BD': 'v', '\u03C1': 'p', '\u03B9': 'i',
      '\u03BA': 'k', '\u03C5': 'u', '\u0131': 'i', '\u0269': 'i', '\u0261': 'g', '\u2113': 'l' };
    // The identity used for per-viewer limits and "already in the queue": NFKC, case fold, invisible characters removed,
    // accents dropped, look-alike letters mapped. Display names are never changed by this.
    function nameKey(u) {
      let t = String(u == null ? '' : u).normalize('NFKC').replace(INVISIBLE_RE, '');
      t = t.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(INVISIBLE_RE, '');
      t = Array.from(t).map(function (c) { return CONFUSABLE[c] || c; }).join('');
      return t.normalize('NFKC').replace(/\s+/g, ' ').trim();
    }
    // Approval: a chat video plays ONLY if the streamer approved it (button, "approve all", or adding it by hand).
    // This does not read any lane setting, so a stored settings file cannot turn it off.
    function isApproved(e) { return !!e && e.approved === true && e.held !== true; }
    // May this entry appear on the stream overlay / Now Playing card? Unapproved video requests may not.
    function isPublic(e, laneType) { return laneType === 'youtube' || isMusic(laneType) ? isApproved(e) : !(e && e.held); }

    function normalizeSlug(input) {
      let s = String(input == null ? '' : input).trim().toLowerCase();
      s = s.replace(/^https?:\/\/(www\.)?kick\.com\//, '').replace(/^@/, '').split(/[/?#]/)[0];
      return /^[a-z0-9_-]{1,40}$/.test(s) ? s : null;
    }
    function normalizeRoomId(input) {
      const s = String(input == null ? '' : input).trim();
      return /^\d{1,12}$/.test(s) ? s : null;
    }
    function normalizeKey(input) {
      const s = String(input == null ? '' : input).trim();
      return /^[A-Za-z0-9]{8,64}$/.test(s) ? s : null;
    }
    function clampInt(v, lo, hi, dflt) {
      const n = parseInt(v, 10);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
    }
    // Optional key worker URL: https only, no user:pass, no #fragment, no spaces. Returns the normalized href or null.
    function normalizeKeyUrl(input) {
      const s = String(input == null ? '' : input).trim();
      if (!s || s.length > 300 || /[\s#]/.test(s)) return null;
      let u;
      try { u = new URL(s); } catch (e) { return null; }
      if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return null;
      return u.href;
    }
    function keyUrlOrigin(input) { const h = normalizeKeyUrl(input); return h ? new URL(h).origin : null; }
    // Relay URL (v3): an origin only. https:// for any host; http:// only for loopback (local testing).
    // Returns the origin ("https://relay.example") or null.
    function normalizeRelayUrl(input) {
      const s = String(input == null ? '' : input).trim();
      if (!s || s.length > 300 || /[\s#?]/.test(s)) return null;
      let u;
      try { u = new URL(s); } catch (e) { return null; }
      if (u.username || u.password || !u.hostname) return null;
      if (u.pathname !== '/' && u.pathname !== '') return null;
      const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loop)) return null;
      return u.origin;
    }
    // A join command spelled like a mod command ("!draw") would be ambiguous, so the two cannot be combined.
    function modCollision(command) { return MOD_WORDS.indexOf(String(command || '').slice(1).toLowerCase()) !== -1; }


    /* ---------- lanes (schema v3) ----------
     * A lane is one queue with its own chat command. Every install has at least one (the first is the "default
     * lane": it is what old data migrates into, what mod commands and !pos use when no lane is named).
     * lane = { id, name, command, type: 'text'|'youtube'|'songs', open, maxEntries, textMode, overlay,
     *          perViewer, hold, maxPlayMins, playInOverlay, cooldownSecs }
     *   hold / maxPlayMins / playInOverlay only matter for 'youtube'; perViewer matters for 'youtube' and 'songs';
     *   cooldownSecs only for 'songs'. To add a NEW lane type, see "add a new lane" in learn.html. */
    function validId(id) { return typeof id === 'string' && /^[a-z0-9_-]{1,24}$/.test(id) && id !== '__proto__' && id !== 'constructor' && id !== 'prototype'; }
    function defaultLane(over) {
      return Object.assign({ id: DEFAULT_LANE_ID, name: 'Queue', command: '!q', type: 'text', open: true, maxEntries: MAX_ENTRIES_CAP,
        textMode: true, overlay: true, perViewer: 1, hold: true, maxPlayMins: 0, playInOverlay: false, volume: 100, cooldownSecs: 30 }, over || {});
    }
    function typeDefaults(type) {
      if (type === 'youtube') return { name: 'YouTube', command: '!yt', type: 'youtube', maxEntries: 50, textMode: false };
      if (type === 'songs') return { name: 'Songs', command: '!sr', type: 'songs', maxEntries: 50, textMode: true };
      if (type === 'spotify') return { name: 'Spotify', command: '!spotify', type: 'spotify', maxEntries: 50, textMode: false, hold: true };
      if (type === 'soundcloud') return { name: 'SoundCloud', command: '!sc', type: 'soundcloud', maxEntries: 50, textMode: false, hold: true };
      if (type === 'jamendo') return { name: 'Jamendo', command: '!jam', type: 'jamendo', maxEntries: 50, textMode: false, hold: true };
      return { name: 'Queue', command: '!q', type: 'text' };
    }
    // Music PROVIDER lanes: each plays one service's own embed (Spotify, SoundCloud) or audio stream (Jamendo). All need approval first.
    const MUSIC_TYPES = ['spotify', 'soundcloud', 'jamendo'];
    function isMusic(type) { return MUSIC_TYPES.indexOf(type) !== -1; }
    function laneType(t) { return t === 'youtube' ? 'youtube' : t === 'songs' ? 'songs' : isMusic(t) ? t : 'text'; }
    function sanitizeLane(raw) {
      if (!isObj(raw) || !validId(raw.id)) return null;
      const type = laneType(raw.type);
      const d = defaultLane(typeDefaults(type));
      const command = normalizeCommand(raw.command);
      if (!command) return null;
      return {
        id: raw.id, name: cleanText(raw.name, 24) || d.name, command: command, type: type,
        open: typeof raw.open === 'boolean' ? raw.open : true,
        maxEntries: clampInt(raw.maxEntries, 1, MAX_ENTRIES_CAP, d.maxEntries),
        textMode: type === 'youtube' || isMusic(type) ? false : type === 'songs' ? true : (typeof raw.textMode === 'boolean' ? raw.textMode : true),
        overlay: typeof raw.overlay === 'boolean' ? raw.overlay : true,
        perViewer: type === 'youtube' || type === 'songs' || isMusic(type) ? clampInt(raw.perViewer, 1, 10, 1) : 1,
        cooldownSecs: type === 'songs' || isMusic(type) ? clampInt(raw.cooldownSecs, 0, 3600, 30) : 30,
        hold: type === 'youtube' || isMusic(type), // approval is mandatory for anything playable; the stored value is ignored
        maxPlayMins: type === 'youtube' ? clampInt(raw.maxPlayMins, 0, 600, 0) : 0,
        volume: type === 'youtube' ? clampInt(raw.volume, 0, 100, 100) : 100,
        playInOverlay: (type === 'youtube' || isMusic(type)) && raw.playInOverlay === true
      };
    }
    // Always returns 1..MAX_LANES lanes with unique ids and unique commands (a later duplicate is dropped).
    function sanitizeLanes(rawList, legacy) {
      const out = [];
      const ids = new Set(), cmds = new Set();
      (Array.isArray(rawList) ? rawList : []).forEach(function (r) {
        const l = sanitizeLane(r);
        if (!l || out.length >= MAX_LANES || ids.has(l.id) || cmds.has(l.command.toLowerCase())) return;
        ids.add(l.id); cmds.add(l.command.toLowerCase()); out.push(l);
      });
      if (!out.length) {
        const g = isObj(legacy) ? legacy : {};
        out.push(sanitizeLane(defaultLane({
          command: normalizeCommand(g.command) || '!q', open: typeof g.open === 'boolean' ? g.open : true,
          maxEntries: clampInt(g.maxEntries, 1, MAX_ENTRIES_CAP, MAX_ENTRIES_CAP), textMode: typeof g.textMode === 'boolean' ? g.textMode : true,
          name: typeof g.title === 'string' ? cleanText(g.title, 24) || 'Queue' : 'Queue'
        })));
      }
      return out;
    }
    function findLane(settings, idOrArg) {
      const lanes = settings && Array.isArray(settings.lanes) ? settings.lanes : [];
      const a = String(idOrArg == null ? '' : idOrArg).trim().toLowerCase();
      if (!a) return null;
      const bare = a[0] === '!' ? a : '!' + a;
      return lanes.find(function (l) { return l.id === a; }) || lanes.find(function (l) { return l.command.toLowerCase() === bare; }) ||
        lanes.find(function (l) { return l.name.toLowerCase() === a; }) || null;
    }
    function defaultLaneOf(settings) { return settings.lanes[0]; }
    // Which lane does a chat message belong to? { lane, rest } or null. Commands are unique, so at most one matches.
    // This is the first stop for every chat message. To rename a command you never touch this function: the command
    // text lives in the lane's settings, and matchCommand() just compares against it.
    function routeCommand(settings, message) {
      const lanes = settings && Array.isArray(settings.lanes) ? settings.lanes : [];
      for (let i = 0; i < lanes.length; i++) {
        const rest = matchCommand(message, lanes[i].command);
        if (rest === null) continue;
        // A song request (!sr) is routed by what it contains: a YouTube id/link -> the YouTube lane, a Spotify track id/link -> the
        // Spotify lane, "soundcloud artist/track" or a soundcloud.com link -> the SoundCloud lane, "jamendo <words>" -> the Jamendo
        // lane. Each only if you HAVE such a lane; otherwise it stays an ordinary song request. Per-lane commands (!yt, !spotify,
        // !sc, !jam) always work too and never need detection.
        if (lanes[i].type === 'songs') {
          const hit = detectProvider(rest);
          if (hit) {
            const target = lanes.find(function (l) { return l.type === hit.type; });
            if (target) return { lane: target, rest: hit.rest };
          }
        }
        return { lane: lanes[i], rest: rest };
      }
      return null;
    }
    // The text after the first word of a command line ("!next songs" -> "songs").
    function commandArg(message) { return String(message == null ? '' : message).trim().replace(/^\S+\s*/, ''); }
    // What does an !sr request contain? -> { type, rest } or null. Strict parsers decide; nothing here touches the network.
    function detectProvider(rest) {
      if (songVideoId(rest)) return { type: 'youtube', rest: rest };
      if (parseSpotifyId(rest, true)) return { type: 'spotify', rest: rest };
      const sc = /^(soundcloud)\s+(\S.*)$/i.exec(String(rest || '').trim());
      if (sc && parseSoundcloudPath(sc[2])) return { type: 'soundcloud', rest: sc[2] };
      // a bare "artist/track" is NOT detected here: "AC/DC - Thunderstruck" is a band, not a SoundCloud track. Links and the
      // "soundcloud artist/track" form are; a !sc lane accepts the bare short form.
      if (!sc && /^(https?:\/\/)?(www\.|m\.)?soundcloud\.com\//i.test(String(rest || '').trim().split(/\s+/)[0]) && parseSoundcloudPath(rest)) return { type: 'soundcloud', rest: rest };
      const jm = /^jamendo\s+(\S.*)$/i.exec(String(rest || '').trim());
      if (jm) return { type: 'jamendo', rest: jm[1] };
      return null;
    }
    function laneId() { return 'l' + Math.random().toString(36).slice(2, 8); }
    function checkLaneCommand(settings, command, exceptId) {
      const c = normalizeCommand(command);
      if (!c) return 'Use ! plus 1 to 24 characters, no spaces (for example !q, !sr, !yt).';
      if (settings.modCommands && modCollision(c)) return c + ' is a mod command word while mod commands are on.';
      if (settings.nowCmd && c.toLowerCase() === settings.nowCmd.toLowerCase()) return c + ' is already the Now Playing command.';
      const clash = settings.lanes.find(function (l) { return l.id !== exceptId && l.command.toLowerCase() === c.toLowerCase(); });
      if (clash) return c + ' is already the command of the lane "' + clash.name + '".';
      return '';
    }
    // Lane edits return { ok, lanes, lane?, error? } and never touch their input.
    function addLane(settings, spec) {
      if (settings.lanes.length >= MAX_LANES) return { ok: false, error: 'At most ' + MAX_LANES + ' lanes.' };
      const type = laneType(spec && spec.type);
      const err = checkLaneCommand(settings, spec && spec.command);
      if (err) return { ok: false, error: err };
      let id = validId(spec && spec.id) ? spec.id : laneId();
      while (settings.lanes.some(function (l) { return l.id === id; })) id = laneId();
      const lane = sanitizeLane(Object.assign(defaultLane(typeDefaults(type)), spec, { id: id, type: type, command: normalizeCommand(spec.command) }));
      if (!lane) return { ok: false, error: 'Could not add that lane.' };
      return { ok: true, lane: lane, lanes: settings.lanes.concat([lane]) };
    }
    function updateLane(settings, id, patch) {
      const i = settings.lanes.findIndex(function (l) { return l.id === id; });
      if (i === -1) return { ok: false, error: 'No such lane.' };
      const p = isObj(patch) ? patch : {};
      if (Object.prototype.hasOwnProperty.call(p, 'command')) {
        const err = checkLaneCommand(settings, p.command, id);
        if (err) return { ok: false, error: err };
      }
      const merged = Object.assign({}, settings.lanes[i], p, { id: id, type: settings.lanes[i].type });
      if (Object.prototype.hasOwnProperty.call(p, 'command')) merged.command = normalizeCommand(p.command);
      const lane = sanitizeLane(merged);
      if (!lane) return { ok: false, error: 'Could not change that lane.' };
      const lanes = settings.lanes.slice(); lanes[i] = lane;
      return { ok: true, lane: lane, lanes: lanes };
    }
    function removeLane(settings, id) {
      if (settings.lanes.length <= 1) return { ok: false, error: 'ChatQ always keeps at least one lane.' };
      if (!settings.lanes.some(function (l) { return l.id === id; })) return { ok: false, error: 'No such lane.' };
      return { ok: true, lanes: settings.lanes.filter(function (l) { return l.id !== id; }) };
    }

    /* ---------- YouTube ids (keyless: syntax only, no network) ----------
     * Accepts the 11-character id, or a YouTube link (watch?v=, youtu.be/, shorts/, embed/, live/, v/, with extra
     * parameters). Only the first word of the text is looked at. Anything else is null (ignored silently).
     * Hosts are an exact list (no look-alikes, no user:pass@, no port). The id itself must be exactly 11 of
     * [A-Za-z0-9_-]: trailing punctuation or extra characters make it invalid. */
    const YT_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be'];
    function parseVideoId(input) {
      const t = String(input == null ? '' : input).trim();
      if (!t || t.length > 600) return null;
      const tok = t.split(/\s+/)[0];
      if (VID_RE.test(tok)) return tok;
      let s = tok;
      if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)[/?]/i.test(s)) s = 'https://' + s;
      if (!/^https?:\/\//i.test(s)) return null;
      let u;
      try { u = new URL(s); } catch (e) { return null; }
      if (u.username || u.password || u.port) return null;
      const host = u.hostname.toLowerCase();
      if (YT_HOSTS.indexOf(host) === -1) return null;
      const parts = u.pathname.split('/');
      let cand = null;
      if (host === 'youtu.be') cand = parts[1];
      else if (parts[1] === 'watch') {
        const q = u.search.replace(/^\?/, '').split('&');
        for (let i = 0; i < q.length; i++) if (q[i].indexOf('v=') === 0) { cand = q[i].slice(2); break; }
      } else if (['shorts', 'embed', 'live', 'v'].indexOf(parts[1]) !== -1) cand = parts[2];
      return typeof cand === 'string' && VID_RE.test(cand) ? cand : null;
    }
    // In a SONG request an 11-letter word is usually a song ("Radioactive"), not a video id. A bare 11-character token only counts as an
    // id when it looks random like one: it has a digit, "-", "_" or a capital letter after the first letter. Links always count.
    function songVideoId(input) {
      const vid = parseVideoId(input);
      if (!vid) return null;
      const tok = String(input).trim().split(/\s+/)[0];
      if (tok === vid && !/[0-9_-]|.[A-Z]/.test(vid)) return null;
      return vid;
    }
    function thumbUrl(vid) { return VID_RE.test(vid) ? 'https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg' : ''; }

    /* ---------- music providers: STRICT id parsers (syntax only, no network) ----------
     * Whatever a viewer types is first reduced to a small validated token here. Only that token is ever used to build an embed
     * address, and only through encodeURIComponent / fixed templates, so chat text can never become part of a URL by accident. */
    const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
    const SPOTIFY_HOSTS = ['open.spotify.com'];
    // Spotify track id (22 base62 characters) from: the bare id, an open.spotify.com/track/<id> link (also /intl-xx/track/<id>,
    // any ?si= tracking), or a spotify:track:<id> uri. `bareStrict`: a bare 22-letter word must look random (digit or inner capital)
    // so a 22-letter song title is not mistaken for an id (used by the smart !sr routing; a !spotify lane accepts any 22 base62).
    function parseSpotifyId(input, bareStrict) {
      const t = String(input == null ? '' : input).trim();
      if (!t || t.length > 600) return null;
      const tok = t.split(/\s+/)[0];
      if (SPOTIFY_ID_RE.test(tok)) return bareStrict && !/[0-9]|.[A-Z]/.test(tok) ? null : tok;
      const uri = /^spotify:track:([A-Za-z0-9]{22})$/.exec(tok);
      if (uri) return uri[1];
      let s = tok;
      if (/^open\.spotify\.com\//i.test(s)) s = 'https://' + s;
      if (!/^https?:\/\//i.test(s)) return null;
      let u;
      try { u = new URL(s); } catch (e) { return null; }
      if (u.protocol !== 'https:' || u.username || u.password || u.port || SPOTIFY_HOSTS.indexOf(u.hostname.toLowerCase()) === -1) return null;
      const m = /^\/(?:intl-[a-z]{2,5}(?:-[a-z]{2,4})?\/)?track\/([A-Za-z0-9]{22})\/?$/.exec(u.pathname);
      return m ? m[1] : null;
    }
    // SoundCloud track = "artist/track" (two url slugs). Accepts a soundcloud.com / www. / m. link, or the short chat-friendly form
    // "artist/track" (chat link filters often block links). Slugs: letters, digits, "-" and "_" only. Playlists (/sets/), profile
    // pages and site sections are refused. Returns the canonical "artist/track" or null.
    const SC_HOSTS = ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'];
    const SC_SLUG_RE = /^[A-Za-z0-9_-]{1,100}$/;
    const SC_RESERVED = ['discover', 'stream', 'you', 'search', 'upload', 'settings', 'charts', 'feed', 'pages', 'terms-of-use', 'popular', 'mobile', 'notifications', 'messages', 'people', 'stations', 'tags', 'jobs', 'imprint', 'community-guidelines', 'creators', 'go'];
    function parseSoundcloudPath(input) {
      const t = String(input == null ? '' : input).trim();
      if (!t || t.length > 400) return null;
      let tok = t.split(/\s+/)[0];
      let path;
      if (/^(https?:\/\/)?(www\.|m\.)?soundcloud\.com\//i.test(tok)) {
        let u;
        try { u = new URL(/^https?:/i.test(tok) ? tok : 'https://' + tok); } catch (e) { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (u.username || u.password || u.port || SC_HOSTS.indexOf(u.hostname.toLowerCase()) === -1) return null;
        path = u.pathname.replace(/^\/+|\/+$/g, '');
      } else {
        path = tok.replace(/^\/+|\/+$/g, '');
      }
      const parts = path.split('/');
      if (parts.length !== 2 || !SC_SLUG_RE.test(parts[0]) || !SC_SLUG_RE.test(parts[1])) return null;
      if (SC_RESERVED.indexOf(parts[0].toLowerCase()) !== -1 || ['sets', 'likes', 'reposts', 'tracks', 'albums', 'followers', 'following', 'popular-tracks', 'comments'].indexOf(parts[1].toLowerCase()) !== -1) return null;
      return parts[0] + '/' + parts[1];
    }
    // Official embed addresses, built ONLY from validated ids/paths.
    function spotifyEmbedUrl(id) { return SPOTIFY_ID_RE.test(id) ? 'https://open.spotify.com/embed/track/' + id : ''; }
    function soundcloudEmbedUrl(path) {
      const p = parseSoundcloudPath(path);
      return p && p === path ? 'https://w.soundcloud.com/player/?url=' + encodeURIComponent('https://soundcloud.com/' + p) + '&auto_play=true&hide_related=true&show_comments=false&visual=false' : '';
    }
    // Jamendo: the streamer's own client_id (free, from devportal.jamendo.com): letters/digits only. The audio address that comes
    // back from the API is accepted ONLY from Jamendo's documented audio host over https.
    const JAMENDO_ID_RE = /^[A-Za-z0-9]{4,40}$/;
    const JAMENDO_AUDIO_HOSTS = ['prod-1.storage.jamendo.com'];
    function jamendoAudioUrl(u) {
      if (typeof u !== 'string' || !u || u.length > 600 || /[\s"'<>]/.test(u)) return '';
      let x;
      try { x = new URL(u); } catch (e) { return ''; }
      if (x.protocol !== 'https:' || x.username || x.password || x.port || JAMENDO_AUDIO_HOSTS.indexOf(x.hostname) === -1) return '';
      return x.href;
    }
    // Reduce ONE raw Jamendo API result to the few fields ChatQ keeps, or null if it is not usable. Everything is validated.
    function sanitizeJamendoTrack(r) {
      if (!isObj(r)) return null;
      const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : '';
      const audio = jamendoAudioUrl(r.audio);
      if (!/^\d{1,12}$/.test(id) || !audio) return null;
      const name = cleanText(typeof r.name === 'string' ? r.name : '', 100), artist = cleanText(typeof r.artist_name === 'string' ? r.artist_name : '', 80);
      if (!name) return null;
      return { id: id, title: name, artist: artist, audio: audio };
    }
    // The Jamendo search address for a viewer's words. The key and the words are encoded; nothing else is variable.
    function jamendoSearchUrl(clientId, words) {
      if (!JAMENDO_ID_RE.test(String(clientId || ''))) return '';
      const q = cleanText(words, 80);
      if (!q) return '';
      return 'https://api.jamendo.com/v3.0/tracks/?client_id=' + encodeURIComponent(clientId) + '&format=json&limit=1&audioformat=mp32&search=' + encodeURIComponent(q);
    }

    function sanitizeSettings(raw) {
      const r = raw && typeof raw === 'object' ? raw : {};
      const s = Object.assign({}, DEFAULT_SETTINGS);
      if (typeof r.channel === 'string') s.channel = normalizeSlug(r.channel) || '';
      s.command = normalizeCommand(r.command) || DEFAULT_SETTINGS.command;
      if (typeof r.open === 'boolean') s.open = r.open;
      s.maxEntries = clampInt(r.maxEntries, 1, MAX_ENTRIES_CAP, DEFAULT_SETTINGS.maxEntries);
      if (typeof r.textMode === 'boolean') s.textMode = r.textMode;
      s.overlayCount = clampInt(r.overlayCount, 1, 30, DEFAULT_SETTINGS.overlayCount);
      s.theme = r.theme === 'light' ? 'light' : 'dark';
      if (typeof r.title === 'string') s.title = cleanText(r.title, 40) || DEFAULT_SETTINGS.title;
      if (typeof r.key === 'string') s.key = normalizeKey(r.key) || '';
      if (r.roomId != null) s.roomId = normalizeRoomId(r.roomId) || '';
      if (typeof r.connected === 'boolean') s.connected = r.connected;
      if (typeof r.urlSig === 'string') s.urlSig = r.urlSig.slice(0, 500);
      if (typeof r.keyUrl === 'string') s.keyUrl = normalizeKeyUrl(r.keyUrl) || '';
      if (typeof r.modCommands === 'boolean') s.modCommands = r.modCommands;
      s.lanes = sanitizeLanes(r.lanes, r);
      const L0 = s.lanes[0];
      s.command = L0.command; s.open = L0.open; s.maxEntries = L0.maxEntries; s.textMode = L0.textMode; s.title = L0.name; // mirrors
      s.nowCmd = normalizeCommand(r.nowCmd) || '';
      if (s.nowCmd && (s.lanes.some(function (l) { return l.command.toLowerCase() === s.nowCmd.toLowerCase(); }) || (s.modCommands && modCollision(s.nowCmd)))) s.nowCmd = ''; // a lane command wins
      s.nowSecs = clampInt(r.nowSecs, 2, 60, DEFAULT_SETTINGS.nowSecs);
      s.jamendoId = typeof r.jamendoId === 'string' && JAMENDO_ID_RE.test(r.jamendoId.trim()) ? r.jamendoId.trim() : '';
      if (s.modCommands && s.lanes.some(function (l) { return modCollision(l.command); })) s.modCommands = false; // collision: the join command wins
      s.drawCount = clampInt(r.drawCount, 1, DRAW_MAX_WINNERS, DEFAULT_SETTINGS.drawCount);
      if (typeof r.drawExclude === 'boolean') s.drawExclude = r.drawExclude;
      s.bannerSecs = clampInt(r.bannerSecs, 0, 3600, DEFAULT_SETTINGS.bannerSecs);
      s.chatSource = r.chatSource === 'relay' ? 'relay' : 'pusher';
      if (typeof r.relayUrl === 'string') s.relayUrl = normalizeRelayUrl(r.relayUrl) || '';
      s.replies = r.replies === true;
      s.replyClosed = r.replyClosed === true;
      const R = root.ChatQReplies;
      s.replyTpl = R ? R.sanitizeTemplates(r.replyTpl) : null;
      return s;
    }

    // Badges recorded on an entry: short lowercase type strings, bounded. Recorded only, never verified.
    function sanitizeBadges(b) {
      const out = [];
      if (!Array.isArray(b)) return out;
      for (let i = 0; i < b.length && i < 50 && out.length < BADGES_MAX; i++) {
        const x = b[i];
        if (typeof x === 'string' && /^[a-z0-9_-]{1,24}$/.test(x) && out.indexOf(x) === -1) out.push(x);
      }
      return out;
    }

    // idx (optional) lets migration keep a v1-shaped item that lost its id: it gets a stable "mig<idx>" id.
    function sanitizeEntry(e, idx) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
      let id = typeof e.id === 'string' && e.id ? e.id.slice(0, 80) : null;
      if (!id) {
        if (idx == null || typeof e.user !== 'string' || !e.user.trim()) return null; // unreadable: drop
        id = 'mig' + idx;
      }
      const status = e.status === 'done' ? 'done' : 'open';
      // v1 entries have no "src": chat entries had ids "m_<msgid>", manual ones generated ids (best guess).
      const src = e.src === 'manual' || e.src === 'chat' ? e.src : (id.indexOf('m_') === 0 ? 'chat' : 'manual');
      const out = {
        id: id, user: cleanUser(e.user), text: cleanText(e.text, MAX_TEXT),
        joinedAt: Number.isFinite(e.joinedAt) ? e.joinedAt : 0, status: status,
        doneAt: status === 'done' && Number.isFinite(e.doneAt) ? e.doneAt : null,
        src: src, badges: sanitizeBadges(e.badges),
        // new in v3: YouTube lane entries
        vid: typeof e.vid === 'string' && VID_RE.test(e.vid) ? e.vid : '', held: e.held === true, approved: e.approved === true, started: e.started === true
      };
      // new in v3.3: provider entries. prov + pid are re-validated every time they are loaded, so a hand-edited or hostile save
      // can never put anything but a real id, path or Jamendo audio address into an embed.
      const prov = isMusic(e.prov) ? e.prov : '';
      const pid = typeof e.pid === 'string' ? e.pid : '';
      if (prov === 'spotify' && SPOTIFY_ID_RE.test(pid)) { out.prov = prov; out.pid = pid; }
      else if (prov === 'soundcloud' && parseSoundcloudPath(pid) === pid) { out.prov = prov; out.pid = pid; }
      else if (prov === 'jamendo' && /^\d{1,12}$/.test(pid) && jamendoAudioUrl(e.audio)) { out.prov = prov; out.pid = pid; out.audio = jamendoAudioUrl(e.audio); }
      if (Number.isFinite(e.err)) out.err = e.err;
      return out;
    }

    // Validates whatever came out of storage (it may be old, partial, or corrupted by hand edits).
    function sanitizeQueue(raw) {
      const r = raw && typeof raw === 'object' ? raw : {};
      const ids = new Set();
      const entries = [];
      (Array.isArray(r.entries) ? r.entries : []).forEach(function (e, i) {
        const x = sanitizeEntry(e, i);
        if (!x) return;
        if (ids.has(x.id)) x.id = x.id.slice(0, 70) + '~' + i; // duplicate id (corrupt data): keep the entry, re-id it
        if (ids.has(x.id)) return;
        ids.add(x.id); entries.push(x);
      });
      const q = { entries: entries, picked: null, seen: [] };
      if (typeof r.picked === 'string' && entries.some(function (e) { return e.id === r.picked && e.status === 'open'; })) q.picked = r.picked;
      if (Array.isArray(r.seen)) q.seen = r.seen.filter(function (x) { return typeof x === 'string'; }).slice(-SEEN_KEEP);
      trimDone(q);
      return q;
    }

    function openEntries(q) { return q.entries.filter(function (e) { return e.status === 'open'; }); }
    function doneEntries(q) { return q.entries.filter(function (e) { return e.status === 'done'; }); }

    function trimDone(q) {
      const done = doneEntries(q);
      if (done.length <= DONE_KEEP) return;
      done.sort(function (a, b) { return (a.doneAt || 0) - (b.doneAt || 0); });
      const drop = new Set(done.slice(0, done.length - DONE_KEEP).map(function (e) { return e.id; }));
      q.entries = q.entries.filter(function (e) { return !drop.has(e.id); });
    }

    let idCounter = 0;
    function genId() { idCounter = (idCounter + 1) % 1e6; return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) + idCounter.toString(36); }

    // Records a chat message id; false if it was already handled (same message delivered twice, or the
    // other listening page - admin + overlay - got there first). Shared by joins and mod commands.
    function markSeen(q, msgId) {
      if (q.seen.indexOf(msgId) !== -1) return false;
      q.seen.push(msgId);
      if (q.seen.length > SEEN_KEEP) q.seen.splice(0, q.seen.length - SEEN_KEEP);
      return true;
    }

    // The second stop: put a request into a queue, applying the lane's rules.
    // input: { user, text, msgId?, id?, manual?, badges? }. Returns { ok, action|reason, entry? }.
    //   ok:true  -> action is 'added', 'updated' (same viewer, new text) or 'unchanged'
    //   ok:false -> reason is 'closed', 'full', 'duplicate', 'invalid', 'viewer_cap' or 'cooldown'
    // `now` is passed in (instead of calling Date.now() in here) so tests can pretend time passes.
    // Notice what is NOT here: nothing touches the screen. Chat text is cleaned by cleanText() and stored as plain text.
    function addEntry(q, settings, input, now) {
      if (input.msgId && !markSeen(q, input.msgId)) return { ok: false, reason: 'duplicate' };
      if (!settings.open && !input.manual) return { ok: false, reason: 'closed' };
      if (settings.type === 'youtube') return addVideo(q, settings, input, now);
      if (settings.type === 'songs') return addSong(q, settings, input, now);
      if (isMusic(settings.type)) return addTrack(q, settings, input, now);
      const user = cleanUser(input.user);
      const key = nameKey(user);
      const text = settings.textMode ? cleanText(input.text, MAX_TEXT) : '';
      const badges = input.manual ? [] : sanitizeBadges(input.badges);
      const existing = q.entries.find(function (e) { return e.status === 'open' && nameKey(e.user) === key; });
      if (existing) {
        // Same viewer again: keep their place. New text replaces old; a bare command keeps the old text.
        if (!input.manual && input.badges) existing.badges = badges;
        if (text && text !== existing.text) { existing.text = text; return { ok: true, action: 'updated', entry: existing }; }
        return { ok: true, action: 'unchanged', entry: existing };
      }
      if (openEntries(q).length >= Math.min(settings.maxEntries, MAX_ENTRIES_CAP)) return { ok: false, reason: 'full' };
      let id = input.id || (input.msgId ? 'm_' + input.msgId : genId());
      if (q.entries.some(function (e) { return e.id === id; })) id = genId();
      const entry = { id: id.slice(0, 80), user: user, text: text, joinedAt: now, status: 'open', doneAt: null,
        src: input.manual ? 'manual' : 'chat', badges: badges };
      q.entries.push(entry);
      return { ok: true, action: 'added', entry: entry };
    }


    // YouTube lane join: input.text is what followed the command (an id or a link). Invalid text -> {ok:false, reason:'invalid'}
    // and the caller stays silent. A viewer at the per-viewer cap is refused, except that with a cap of 1 a video that has not
    // started yet is replaced in place (same rule as text lanes). The video that is playing is never replaced.
    function addVideo(q, lane, input, now) {
      const vid = parseVideoId(input.text);
      if (!vid) return { ok: false, reason: 'invalid' };
      const user = cleanUser(input.user);
      const key = nameKey(user);
      const cap = clampInt(lane.perViewer, 1, 10, 1);
      const mine = q.entries.filter(function (e) { return e.status === 'open' && nameKey(e.user) === key; });
      const approved = !!input.manual; // only the streamer's own add is pre-approved
      const held = !approved;
      const same = mine.find(function (e) { return e.vid === vid; });
      if (same) return { ok: true, action: 'unchanged', entry: same };
      if (mine.length >= cap) {
        const repl = cap === 1 ? mine.find(function (e) { return !e.started; }) : null;
        if (!repl) return { ok: false, reason: 'viewer_cap' };
        repl.vid = vid; repl.text = vid; repl.held = held; repl.approved = approved;
        return { ok: true, action: 'updated', entry: repl };
      }
      if (openEntries(q).length >= Math.min(lane.maxEntries, MAX_ENTRIES_CAP)) return { ok: false, reason: 'full' };
      let id = input.id || (input.msgId ? 'm_' + input.msgId : genId());
      if (q.entries.some(function (e) { return e.id === id; })) id = genId();
      const entry = { id: id.slice(0, 80), user: user, text: vid, joinedAt: now, status: 'open', doneAt: null,
        src: input.manual ? 'manual' : 'chat', badges: input.manual ? [] : sanitizeBadges(input.badges), vid: vid, held: held, approved: approved, started: false };
      q.entries.push(entry);
      return { ok: true, action: 'added', entry: entry };
    }
    /* Song request lane ("!sr artist - title"). Rules, in this order:
     *   1. nothing after the command -> ignored ('invalid');
     *   2. the viewer already has `perViewer` open requests (default 1) -> refused ('viewer_cap'): finish or ask the
     *      streamer to remove it first;
     *   3. the viewer asked less than `cooldownSecs` ago (default 30) -> refused ('cooldown'). The time of their last
     *      request is read from the entries themselves (open or done), so it needs no extra storage;
     *   4. the lane is full -> refused ('full').
     * A YouTube id or link as the text still lands here only when there is no YouTube lane (routeCommand sends it to
     * the YouTube lane otherwise); the entry then keeps the id so the page can show the thumbnail.
     * The streamer's own "Add by hand" (input.manual) skips rules 2 and 3. The text is cleaned by cleanText: it is
     * never HTML, and the page only ever shows it with textContent. */
    function addSong(q, lane, input, now) {
      const vid = songVideoId(input.text);
      const text = vid ? vid : cleanText(input.text, MAX_TEXT);
      if (!text) return { ok: false, reason: 'invalid' };
      const user = cleanUser(input.user);
      const key = nameKey(user);
      if (!input.manual) {
        const cap = clampInt(lane.perViewer, 1, 10, 1);
        const mine = q.entries.filter(function (e) { return nameKey(e.user) === key; });
        if (mine.filter(function (e) { return e.status === 'open'; }).length >= cap) return { ok: false, reason: 'viewer_cap' };
        const cool = clampInt(lane.cooldownSecs, 0, 3600, 30) * 1000;
        const last = mine.reduce(function (m, e) { return Math.max(m, e.joinedAt || 0); }, 0);
        if (cool > 0 && last && now - last < cool) return { ok: false, reason: 'cooldown', waitSecs: Math.ceil((cool - (now - last)) / 1000) };
      }
      if (openEntries(q).length >= Math.min(lane.maxEntries, MAX_ENTRIES_CAP)) return { ok: false, reason: 'full' };
      let id = input.id || (input.msgId ? 'm_' + input.msgId : genId());
      if (q.entries.some(function (e) { return e.id === id; })) id = genId();
      const entry = { id: id.slice(0, 80), user: user, text: text, joinedAt: now, status: 'open', doneAt: null,
        src: input.manual ? 'manual' : 'chat', badges: input.manual ? [] : sanitizeBadges(input.badges), vid: vid || '', held: false, approved: false, started: false };
      q.entries.push(entry);
      return { ok: true, action: 'added', entry: entry };
    }
    /* Provider lane join (Spotify / SoundCloud / Jamendo). input.text is what followed the command.
     *   spotify    -> a track id or open.spotify.com link;  soundcloud -> "artist/track" or a soundcloud.com link
     *   jamendo    -> the page already searched Jamendo and passes the result as input.track (see sanitizeJamendoTrack)
     * Anything else is 'invalid' and ignored silently. Same viewer limit and cooldown as the song lane. The entry is ALWAYS held:
     * nothing is embedded or played until the streamer presses Approve. */
    function addTrack(q, lane, input, now) {
      let pid = '', text = '', audio = '';
      if (lane.type === 'spotify') { pid = parseSpotifyId(input.text) || ''; text = 'Spotify track ' + pid; }
      else if (lane.type === 'soundcloud') { pid = parseSoundcloudPath(input.text) || ''; text = pid; }
      else if (lane.type === 'jamendo') {
        const tr = sanitizeJamendoTrack(input.track);
        if (tr) { pid = tr.id; audio = tr.audio; text = tr.artist ? tr.artist + ' - ' + tr.title : tr.title; }
      }
      if (!pid) return { ok: false, reason: 'invalid' };
      const user = cleanUser(input.user);
      const key = nameKey(user);
      if (!input.manual) {
        const mine = q.entries.filter(function (e) { return nameKey(e.user) === key; });
        if (mine.filter(function (e) { return e.status === 'open'; }).length >= clampInt(lane.perViewer, 1, 10, 1)) return { ok: false, reason: 'viewer_cap' };
        const cool = clampInt(lane.cooldownSecs, 0, 3600, 30) * 1000;
        const last = mine.reduce(function (m, e) { return Math.max(m, e.joinedAt || 0); }, 0);
        if (cool > 0 && last && now - last < cool) return { ok: false, reason: 'cooldown', waitSecs: Math.ceil((cool - (now - last)) / 1000) };
      }
      if (openEntries(q).length >= Math.min(lane.maxEntries, MAX_ENTRIES_CAP)) return { ok: false, reason: 'full' };
      let id = input.id || (input.msgId ? 'm_' + input.msgId : genId());
      if (q.entries.some(function (e) { return e.id === id; })) id = genId();
      const entry = { id: id.slice(0, 80), user: user, text: cleanText(text, MAX_TEXT), joinedAt: now, status: 'open', doneAt: null,
        src: input.manual ? 'manual' : 'chat', badges: input.manual ? [] : sanitizeBadges(input.badges), vid: '', held: !input.manual, approved: !!input.manual, started: false,
        prov: lane.type, pid: pid };
      if (audio) entry.audio = audio;
      q.entries.push(entry);
      return { ok: true, action: 'added', entry: entry };
    }
    // "Artist - Title" -> { artist, title }. No " - " -> the whole text is the title. Pure text, never HTML.
    function splitSong(text) {
      const t = String(text == null ? '' : text).trim();
      if (VID_RE.test(t)) return { artist: '', title: '' };
      const i = t.search(/\s[-\u2013\u2014]\s/);
      if (i < 0) return { artist: '', title: t };
      return { artist: t.slice(0, i).trim(), title: t.slice(i + 3).trim() };
    }
    function markStarted(q, id) { const e = find(q, id); if (!e || e.status !== 'open') return false; e.started = true; return true; }
    function setHeld(q, id, held) { const e = find(q, id); if (!e || e.status !== 'open') return false; e.held = !!held; e.approved = !held; return true; }

    function find(q, id) { return q.entries.find(function (e) { return e.id === id; }) || null; }

    function markDone(q, id, now, err) {
      const e = find(q, id);
      if (!e || e.status !== 'open') return false;
      e.status = 'done'; e.doneAt = now;
      if (Number.isFinite(err)) e.err = err;
      if (q.picked === id) q.picked = null;
      trimDone(q);
      return true;
    }
    function removeEntry(q, id) {
      const i = q.entries.findIndex(function (e) { return e.id === id; });
      if (i === -1) return false;
      q.entries.splice(i, 1);
      if (q.picked === id) q.picked = null;
      return true;
    }
    function clearAll(q) { const had = q.entries.length > 0; q.entries = []; q.picked = null; return had; }
    function clearDone(q) { const before = q.entries.length; q.entries = openEntries(q); return q.entries.length !== before; }
    // "!clear": removes the open entries, keeps the Done list.
    function clearOpen(q) { const before = q.entries.length; q.entries = doneEntries(q); q.picked = null; return q.entries.length !== before; }

    // Picks a random open entry id, avoiding the currently picked one when there is a choice.
    function pickRandomId(q, rand) {
      let pool = openEntries(q);
      if (pool.length > 1 && q.picked) pool = pool.filter(function (e) { return e.id !== q.picked; });
      if (!pool.length) return null;
      const r = typeof rand === 'function' ? rand() : Math.random();
      return pool[Math.min(pool.length - 1, Math.floor(r * pool.length))].id;
    }
    function setPicked(q, id) {
      if (id === null) { const had = q.picked !== null; q.picked = null; return had; }
      const e = find(q, id);
      if (!e || e.status !== 'open') return false;
      q.picked = id; return true;
    }
    function pickRandom(q, rand) { const id = pickRandomId(q, rand); if (id) setPicked(q, id); return id; }

    // Exponential backoff 1s, 2s, 4s ... capped at 30s, with +/-20% jitter (still capped).
    function backoffDelay(attempt, rand) {
      const base = Math.min(30000, 1000 * Math.pow(2, Math.max(0, attempt)));
      const r = typeof rand === 'function' ? rand() : Math.random();
      return Math.round(Math.min(30000, base * (0.8 + 0.4 * r)));
    }

    /* ---------- storage schema v3 + migration from v1 and v2 ----------
     * v1 stored: settings {v:1,...}; entries = bare array; picked = id string or null; seen = array of ids.
     * v2 stored: settings {v:2,...}; entries {v:2, entries:[...]}; picked {v:2, id}; seen {v:2, ids:[...]};
     *            draws {v:2, draws:[...], banner}; modlog {v:2, lines:[...], clearArmedAt}.
     * v3 stores: settings {v:3, lanes:[...], ...}; queues {v:3, lanes:{<laneId>:{entries, picked, seen}}};
     *            draws (records carry "lane"); modlog; playstate {v:3, lanes:{<laneId>:{id, t, paused, at}}}.
     * migrate() takes the parsed values (undefined/null = missing; the string "\u0000unreadable" = stored text
     * that is not JSON) and returns clean v3 state plus a report. The v1/v2 single queue becomes the first lane's
     * queue. Items that cannot be read are dropped one by one; everything readable is kept. */
    const UNREADABLE = '\u0000unreadable';
    function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
    function verOf(x) { return x == null ? 0 : x === UNREADABLE ? -1 : isObj(x) && Number.isInteger(x.v) ? x.v : 1; }

    function sanitizeQueues(raw, lanes) {
      const src = isObj(raw) && isObj(raw.lanes) ? raw.lanes : {};
      const out = {};
      lanes.forEach(function (l) {
        const q = out[l.id] = sanitizeQueue(Object.prototype.hasOwnProperty.call(src, l.id) ? src[l.id] : null);
        // Data saved before approval was mandatory: a stored YouTube entry that nobody approved goes back to "held".
        // (The streamer's own hand-added entries count as approved.)
        if (l.type === 'youtube' || isMusic(l.type)) q.entries.forEach(function (e) {
          if (e.src === 'manual') e.approved = true;
          if (e.status === 'open' && e.approved !== true) e.held = true;
        });
      });
      return out;
    }
    function sanitizePlaystate(raw) {
      const out = { lanes: {} };
      if (!isObj(raw) || !isObj(raw.lanes)) return out;
      Object.keys(raw.lanes).slice(0, MAX_LANES * 2).forEach(function (id) {
        const p = raw.lanes[id];
        if (!validId(id) || !isObj(p) || typeof p.id !== 'string' || !p.id) return;
        out.lanes[id] = { id: p.id.slice(0, 80), t: Number.isFinite(p.t) && p.t >= 0 ? Math.min(p.t, 86400) : 0, paused: p.paused === true,
          vol: Number.isFinite(p.vol) ? Math.max(0, Math.min(100, Math.round(p.vol))) : null, at: Number.isFinite(p.at) ? p.at : 0 };
      });
      return out;
    }

    function migrate(raw) {
      const r = raw || {};
      const versions = {};
      let dropped = 0;
      versions.settings = verOf(r.settings);
      if (versions.settings > 0 && !isObj(r.settings)) versions.settings = -1;
      const settings = sanitizeSettings(isObj(r.settings) ? r.settings : null);
      const queuesPresent = isObj(r.queues) && isObj(r.queues.lanes);
      let queues;
      if (queuesPresent) {
        versions.queues = verOf(r.queues);
        queues = sanitizeQueues(r.queues, settings.lanes);
        versions.entries = versions.picked = versions.seen = 0; // stale v2 copies are ignored once v3 data exists
      } else {
        versions.queues = r.queues == null ? 0 : -1;
        let list = [];
        const re = r.entries;
        if (Array.isArray(re)) { list = re; versions.entries = 1; }
        else if (isObj(re) && Array.isArray(re.entries)) { list = re.entries; versions.entries = verOf(re); }
        else versions.entries = re == null ? 0 : -1;
        const kept = [];
        list.forEach(function (e, i) { const x = sanitizeEntry(e, i); if (x) kept.push(x); else dropped++; });
        let picked = null;
        const rp = r.picked;
        if (typeof rp === 'string' && rp !== UNREADABLE) { picked = rp; versions.picked = 1; }
        else if (isObj(rp)) { picked = typeof rp.id === 'string' ? rp.id : null; versions.picked = verOf(rp); }
        else versions.picked = rp == null ? 0 : -1;
        let seen = [];
        const rs = r.seen;
        if (Array.isArray(rs)) { seen = rs; versions.seen = 1; }
        else if (isObj(rs) && Array.isArray(rs.ids)) { seen = rs.ids; versions.seen = verOf(rs); }
        else versions.seen = rs == null ? 0 : -1;
        queues = sanitizeQueues(null, settings.lanes);
        queues[settings.lanes[0].id] = sanitizeQueue({ entries: kept, picked: picked, seen: seen });
      }
      const queue = queues[settings.lanes[0].id];
      versions.draws = r.draws == null ? 0 : isObj(r.draws) ? verOf(r.draws) : -1;
      versions.modlog = r.modlog == null ? 0 : isObj(r.modlog) ? verOf(r.modlog) : -1;
      versions.playstate = r.playstate == null ? 0 : isObj(r.playstate) ? verOf(r.playstate) : -1;
      const draws = sanitizeDraws(r.draws);
      const modlog = sanitizeModlog(r.modlog);
      const playstate = sanitizePlaystate(r.playstate);
      const keys = Object.keys(versions);
      const old = keys.filter(function (k) { return versions[k] === 1 || versions[k] === -1 || (versions[k] > 0 && versions[k] < SCHEMA); });
      const newer = keys.filter(function (k) { return versions[k] > SCHEMA; });
      let kept = 0; Object.keys(queues).forEach(function (k) { kept += queues[k].entries.length; });
      return {
        settings: settings, queues: queues, queue: queue, draws: draws, modlog: modlog, playstate: playstate,
        report: { versions: versions, dropped: dropped, kept: kept, upgraded: old, newer: newer, needsWrite: old.length > 0 || dropped > 0 }
      };
    }

    /* ---------- giveaway draw (verifiable) ----------
     * Canonical entry list: the OPEN entries in queue order, each username lowercased with JavaScript's
     * String.prototype.toLowerCase(), joined with a single "\n" (no trailing newline), UTF-8. listHash =
     * SHA-256 of that string, lowercase hex. Seed = 16 random bytes (crypto.getRandomValues), lowercase hex.
     * Draw k (0-based, for "N winners") uses the list with the winners of draws 0..k-1 removed (order kept).
     * For counter c = 0, 1, 2, ...: h = SHA-256("chatq-draw:" + seed + ":" + listHash + ":" + k + ":" + c);
     * x = first 4 bytes of h as an unsigned big-endian integer. With n names and limit = floor(2^32 / n) * n,
     * x < limit gives the winner index x mod n; otherwise try the next c (rejection sampling: every index is
     * exactly equally likely, no modulo bias). */
    function canonicalUser(u) { return nameKey(u); }
    function canonicalList(users) { return users.map(canonicalUser).join('\n'); }
    // Returns the winner index for one 32-bit value, or -1 when the value must be rejected.
    function acceptU32(x, n) {
      if (!(n >= 1) || !(x >= 0) || x > 4294967295 || x !== Math.floor(x)) return -1;
      const limit = Math.floor(4294967296 / n) * n;
      return x < limit ? x % n : -1;
    }
    // Same rejection sampler with an injectable synchronous source (used by the self-test's bias check).
    function rejectionIndex(n, nextU32) {
      for (let c = 0; c < 64; c++) { const i = acceptU32(nextU32(c), n); if (i >= 0) return { index: i, counter: c }; }
      throw new Error('rejection sampling did not finish');
    }
    function drawMessage(seed, listHash, k, c) { return DRAW_TAG + ':' + seed + ':' + listHash + ':' + k + ':' + c; }
    // users: canonical (lowercase) names, unique. sha256: async (string) -> lowercase hex. Returns {listHash, winners}.
    async function drawWinners(seed, users, count, sha256) {
      if (!/^[0-9a-f]{32,64}$/.test(seed)) throw new Error('bad seed');
      const listHash = await sha256(users.join('\n'));
      const pool = users.slice();
      const winners = [];
      for (let k = 0; k < count && pool.length; k++) {
        const n = pool.length;
        let picked = -1, c = 0;
        for (; c < 64 && picked < 0; c++) {
          const h = await sha256(drawMessage(seed, listHash, k, c));
          picked = acceptU32(parseInt(h.slice(0, 8), 16), n);
          if (picked >= 0) break;
        }
        if (picked < 0) throw new Error('rejection sampling did not finish');
        const key = pool[picked];
        winners.push({ key: key, index: users.indexOf(key), k: k, counter: c });
        pool.splice(picked, 1);
      }
      return { listHash: listHash, winners: winners };
    }
    // The open entries that may win: canonical names in queue order, minus excluded keys, de-duplicated.
    function drawPool(q, excludeKeys) {
      const ex = new Set(excludeKeys || []);
      const seenKeys = new Set();
      const out = [];
      openEntries(q).forEach(function (e) {
        const k = canonicalUser(e.user);
        if (ex.has(k) || seenKeys.has(k)) return;
        seenKeys.add(k); out.push({ key: k, entry: e });
      });
      return out;
    }
    function previousWinners(draws, lane) {
      const out = [];
      draws.draws.forEach(function (d) { if (lane && d.lane !== lane) return; d.winners.forEach(function (w) { if (out.indexOf(w.key) === -1) out.push(w.key); }); });
      return out;
    }
    function seedHex(getRandomValues) {
      const b = new Uint8Array(16);
      getRandomValues(b);
      return Array.from(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
    }
    function sanitizeDrawRecord(d) {
      if (!isObj(d) || typeof d.seed !== 'string' || !/^[0-9a-f]{32,64}$/.test(d.seed) || typeof d.listHash !== 'string' || !/^[0-9a-f]{64}$/.test(d.listHash)) return null;
      const winners = (Array.isArray(d.winners) ? d.winners : []).slice(0, DRAW_MAX_WINNERS).filter(function (w) { return isObj(w) && typeof w.key === 'string' && w.key; })
        .map(function (w) { return { user: cleanUser(typeof w.user === 'string' ? w.user : w.key), key: w.key.slice(0, 200), index: clampInt(w.index, 0, 1e6, 0), k: clampInt(w.k, 0, 100, 0), counter: clampInt(w.counter, 0, 1e6, 0) }; });
      if (!winners.length) return null;
      // stored names are kept exactly (no re-cleaning), so the hash can still be recomputed from them
      const users = Array.isArray(d.users) && d.users.length <= MAX_ENTRIES_CAP && d.users.every(function (u) { return typeof u === 'string' && u.length <= 200; }) ? d.users.slice() : null;
      return {
        id: typeof d.id === 'string' && d.id ? d.id.slice(0, 40) : 'd' + d.seed.slice(0, 12),
        at: Number.isFinite(d.at) ? d.at : 0, seed: d.seed, listHash: d.listHash,
        size: clampInt(d.size, 0, 1e6, users ? users.length : 0), users: users,
        count: clampInt(d.count, 1, DRAW_MAX_WINNERS, winners.length), exclude: d.exclude === true,
        winners: winners, manual: clampInt(d.manual, 0, 1e6, 0), by: cleanText(d.by, 60),
        lane: validId(d.lane) ? d.lane : DEFAULT_LANE_ID
      };
    }
    // Bounded history: last DRAW_KEEP records; only the newest DRAW_USERS_KEEP keep their full name list.
    function sanitizeDraws(raw) {
      const r = isObj(raw) ? raw : {};
      const ids = new Set();
      const draws = (Array.isArray(r.draws) ? r.draws : []).map(sanitizeDrawRecord).filter(function (d) {
        if (!d || ids.has(d.id)) return false; ids.add(d.id); return true;
      }).slice(-DRAW_KEEP);
      draws.forEach(function (d, i) { if (i < draws.length - DRAW_USERS_KEEP) d.users = null; });
      let banner = null;
      if (isObj(r.banner) && typeof r.banner.id === 'string' && ids.has(r.banner.id)) {
        banner = { id: r.banner.id, at: Number.isFinite(r.banner.at) ? r.banner.at : 0, hidden: r.banner.hidden === true };
      }
      return { draws: draws, banner: banner };
    }
    function addDrawRecord(draws, rec) {
      draws.draws.push(rec);
      const clean = sanitizeDraws({ draws: draws.draws, banner: { id: rec.id, at: rec.at, hidden: false } });
      draws.draws = clean.draws; draws.banner = clean.banner;
    }

    /* ---------- CSV export ----------
     * Every cell is quoted ("" inside quotes). A cell starting with = + - @ TAB or CR gets a leading ' so
     * spreadsheet apps show it as text instead of running it as a formula. Rows end with CRLF. */
    function csvCell(v) {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    }
    function toCsv(rows) { return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n'; }
    function iso(t) { return Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : ''; }
    function entriesCsv(q) {
      const rows = [['position', 'user', 'text', 'status', 'source', 'joined_at', 'done_at', 'badges_unverified']];
      let pos = 0;
      openEntries(q).concat(doneEntries(q)).forEach(function (e) {
        rows.push([e.status === 'open' ? String(++pos) : '', e.user, e.text, e.status, e.src, iso(e.joinedAt), iso(e.doneAt), e.badges.join(' ')]);
      });
      return toCsv(rows);
    }
    function drawsCsv(draws) {
      const rows = [['time', 'seed', 'list_hash', 'list_size', 'winners_asked', 'exclude_previous_winners', 'winners', 'winner_indexes', 'manual_entries', 'by', 'list_stored', 'list', 'lane']];
      draws.draws.forEach(function (d) {
        rows.push([iso(d.at), d.seed, d.listHash, String(d.size), String(d.count), d.exclude ? 'yes' : 'no',
          d.winners.map(function (w) { return w.user; }).join('; '), d.winners.map(function (w) { return String(w.index); }).join(' '),
          String(d.manual), d.by, d.users ? 'yes' : 'no', d.users ? d.users.join('\n') : '', d.lane]); // list: one name per line, as hashed
      });
      return toCsv(rows);
    }

    /* ---------- mod commands ----------
     * ASSUMED Kick payload shapes for sender badges (NOT verified against real chat; see README):
     *   payload.sender.identity.badges = [{ type: 'broadcaster'|'moderator'|'subscriber'|'vip'|..., text: '...' }]
     *   payload.sender.badges          = ['moderator', ...] or [{ type: 'moderator' }, ...]
     *   payload.badges                 = same, at the top level (also what ChatQ's own normalized event carries)
     * Types are compared lowercase. Only "broadcaster", "moderator" and "mod" are privileged. Anything missing,
     * unrecognised or malformed means NOT privileged (fail closed). The username and message text are never
     * looked at: a viewer named "moderator", or the channel owner's name without a badge, must not pass
     * (a username is free text anyone can pick close to the owner's; only the badge list is evidence). */
    const PRIVILEGED = ['broadcaster', 'moderator', 'mod'];
    function badgeTypes(payload) {
      const out = [];
      if (!isObj(payload)) return out;
      const sender = isObj(payload.sender) ? payload.sender : null;
      const identity = sender && isObj(sender.identity) ? sender.identity : null;
      [identity && identity.badges, sender && sender.badges, payload.badges].forEach(function (list) {
        if (!Array.isArray(list)) return;
        for (let i = 0; i < list.length && i < 20; i++) {
          const b = list[i];
          const t = typeof b === 'string' ? b : isObj(b) && typeof b.type === 'string' ? b.type : null;
          if (t === null) continue;
          const lt = t.trim().toLowerCase();
          if (/^[a-z0-9_-]{1,24}$/.test(lt) && out.indexOf(lt) === -1) out.push(lt);
        }
      });
      return out;
    }
    function isModSender(payload) { return badgeTypes(payload).some(function (t) { return PRIVILEGED.indexOf(t) !== -1; }); }
    // Bounded badge list for the normalized chat event (privileged badges first, so the bound never drops them).
    function extractBadges(payload) {
      const t = badgeTypes(payload);
      return t.filter(function (x) { return PRIVILEGED.indexOf(x) !== -1; }).concat(t.filter(function (x) { return PRIVILEGED.indexOf(x) === -1; })).slice(0, BADGES_MAX);
    }
    // "!next" etc. as the first word, case-insensitive; null if not a mod command or if it is the join command.
    function parseModCommand(message, joinCommand) {
      const t = String(message == null ? '' : message).trim();
      const m = /^!(next|clear|open|close|draw)(?:\s|$)/i.exec(t);
      if (!m) return null;
      const w = m[1].toLowerCase();
      if (String(joinCommand || '').toLowerCase() === '!' + w) return null;
      return w;
    }
    // At most one call per `key` every `ms`. state: a plain object owned by the caller.
    function rateOk(state, key, now, ms) {
      const last = state['k_' + key];
      if (last != null && now - last < ms) return false;
      state['k_' + key] = now;
      return true;
    }
    function sanitizeModlog(raw) {
      const r = isObj(raw) ? raw : {};
      const lines = (Array.isArray(r.lines) ? r.lines : []).filter(function (l) { return isObj(l) && typeof l.text === 'string'; })
        .map(function (l) { return { at: Number.isFinite(l.at) ? l.at : 0, text: cleanText(l.text, 160) }; }).slice(-MODLOG_KEEP);
      return { lines: lines, clearArmedAt: Number.isFinite(r.clearArmedAt) ? r.clearArmedAt : 0, clearArmedLane: validId(r.clearArmedLane) ? r.clearArmedLane : '' };
    }
    function addModLog(log, now, text) { log.lines.push({ at: now, text: cleanText(text, 160) }); if (log.lines.length > MODLOG_KEEP) log.lines.splice(0, log.lines.length - MODLOG_KEEP); }

    // Diagnostics: field names and value types of an object (never the values), to learn Kick's real payload shape.
    function describeShape(x, depth) {
      const d = depth == null ? 4 : depth;
      if (x === null) return 'null';
      if (Array.isArray(x)) return '[' + x.length + (x.length && d > 0 ? ' x ' + describeShape(x[0], d - 1) : '') + ']';
      if (typeof x !== 'object') return typeof x;
      if (d <= 0) return '{...}';
      const keys = Object.keys(x).sort();
      return '{' + keys.slice(0, 25).map(function (k) { return k.replace(/[^A-Za-z0-9_$-]/g, '?').slice(0, 30) + ':' + describeShape(x[k], d - 1); }).join(',') + (keys.length > 25 ? ',...' : '') + '}';
    }

    function formatAgo(ms) {
      const s = Math.max(0, Math.floor(ms / 1000));
      if (s < 60) return 'just now';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm';
      const h = Math.floor(m / 60);
      return h + 'h ' + (m % 60) + 'm';
    }

    return {
      DEFAULT_SETTINGS: DEFAULT_SETTINGS, escapeRegExp: escapeRegExp, normalizeCommand: normalizeCommand,
      matchCommand: matchCommand, cleanText: cleanText, cleanUser: cleanUser, normalizeSlug: normalizeSlug,
      normalizeRoomId: normalizeRoomId, normalizeKey: normalizeKey, sanitizeSettings: sanitizeSettings,
      sanitizeQueue: sanitizeQueue, openEntries: openEntries, doneEntries: doneEntries, addEntry: addEntry,
      markDone: markDone, removeEntry: removeEntry, clearAll: clearAll, clearDone: clearDone,
      pickRandomId: pickRandomId, pickRandom: pickRandom, setPicked: setPicked, backoffDelay: backoffDelay,
      formatAgo: formatAgo, genId: genId,
      // v2
      SCHEMA: SCHEMA, UNREADABLE: UNREADABLE, MOD_WORDS: MOD_WORDS, normalizeKeyUrl: normalizeKeyUrl, keyUrlOrigin: keyUrlOrigin,
      normalizeRelayUrl: normalizeRelayUrl, modCollision: modCollision, sanitizeBadges: sanitizeBadges, sanitizeEntry: sanitizeEntry, nameKey: nameKey, isApproved: isApproved, isPublic: isPublic, markSeen: markSeen, clearOpen: clearOpen,
      migrate: migrate, canonicalUser: canonicalUser, canonicalList: canonicalList, acceptU32: acceptU32, rejectionIndex: rejectionIndex,
      drawMessage: drawMessage, drawWinners: drawWinners, drawPool: drawPool, previousWinners: previousWinners, seedHex: seedHex,
      sanitizeDraws: sanitizeDraws, addDrawRecord: addDrawRecord, csvCell: csvCell, toCsv: toCsv, entriesCsv: entriesCsv, drawsCsv: drawsCsv,
      badgeTypes: badgeTypes, isModSender: isModSender, extractBadges: extractBadges, parseModCommand: parseModCommand, rateOk: rateOk,
      sanitizeModlog: sanitizeModlog, addModLog: addModLog, describeShape: describeShape,
      // v3 lanes + YouTube
      DEFAULT_LANE_ID: DEFAULT_LANE_ID, MAX_LANES: MAX_LANES, validId: validId, defaultLane: defaultLane, sanitizeLane: sanitizeLane, sanitizeLanes: sanitizeLanes,
      findLane: findLane, newLaneId: laneId, routeCommand: routeCommand, commandArg: commandArg, checkLaneCommand: checkLaneCommand, addLane: addLane, updateLane: updateLane, removeLane: removeLane,
      parseVideoId: parseVideoId, songVideoId: songVideoId, thumbUrl: thumbUrl, sanitizeQueues: sanitizeQueues, sanitizePlaystate: sanitizePlaystate, markStarted: markStarted, setHeld: setHeld, addVideo: addVideo,
      // v3.2 songs
      addSong: addSong, splitSong: splitSong, laneType: laneType, laneDefaults: typeDefaults,
      // v3.3 music provider lanes
      MUSIC_TYPES: MUSIC_TYPES, isMusic: isMusic, addTrack: addTrack, detectProvider: detectProvider, parseSpotifyId: parseSpotifyId,
      parseSoundcloudPath: parseSoundcloudPath, spotifyEmbedUrl: spotifyEmbedUrl, soundcloudEmbedUrl: soundcloudEmbedUrl,
      jamendoAudioUrl: jamendoAudioUrl, sanitizeJamendoTrack: sanitizeJamendoTrack, jamendoSearchUrl: jamendoSearchUrl
    };
  })();
  Core.CONST = Object.freeze({ MAX_TEXT: MAX_TEXT, MAX_ENTRIES_CAP: MAX_ENTRIES_CAP, MAX_LANES: MAX_LANES, DEFAULT_LANE_ID: DEFAULT_LANE_ID, SCHEMA: SCHEMA, DRAW_MAX_WINNERS: DRAW_MAX_WINNERS, DRAW_USERS_KEEP: DRAW_USERS_KEEP });
  root.ChatQueueCore = Core;
})(typeof window !== 'undefined' ? window : globalThis);
