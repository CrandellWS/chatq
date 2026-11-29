'use strict';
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
  const SCHEMA = 2;                 // storage schema version (v1 stored bare values with no version)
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
      chatSource: 'pusher', relayUrl: '', replies: false, replyTpl: null, replyClosed: false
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

    // If `message` (trimmed) starts with `command` followed by whitespace or end, return the rest
    // (trimmed, possibly ''). Otherwise null. Case-insensitive. Regex characters in the command are escaped.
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
    function cleanUser(u) { return cleanText(u, 40) || '(unknown)'; }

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
      if (s.modCommands && modCollision(s.command)) s.modCommands = false; // collision: the join command wins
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
      return {
        id: id, user: cleanUser(e.user), text: cleanText(e.text, MAX_TEXT),
        joinedAt: Number.isFinite(e.joinedAt) ? e.joinedAt : 0, status: status,
        doneAt: status === 'done' && Number.isFinite(e.doneAt) ? e.doneAt : null,
        src: src, badges: sanitizeBadges(e.badges)
      };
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

    // input: { user, text, msgId?, id?, manual?, badges? }. Returns { ok, action|reason, entry? }.
    function addEntry(q, settings, input, now) {
      if (input.msgId && !markSeen(q, input.msgId)) return { ok: false, reason: 'duplicate' };
      if (!settings.open && !input.manual) return { ok: false, reason: 'closed' };
      const user = cleanUser(input.user);
      const key = user.toLowerCase();
      const text = settings.textMode ? cleanText(input.text, MAX_TEXT) : '';
      const badges = input.manual ? [] : sanitizeBadges(input.badges);
      const existing = q.entries.find(function (e) { return e.status === 'open' && e.user.toLowerCase() === key; });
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

    function find(q, id) { return q.entries.find(function (e) { return e.id === id; }) || null; }

    function markDone(q, id, now) {
      const e = find(q, id);
      if (!e || e.status !== 'open') return false;
      e.status = 'done'; e.doneAt = now;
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

    /* ---------- storage schema v2 + migration from v1 ----------
     * v1 stored: settings {v:1,...}; entries = bare array; picked = id string or null; seen = array of ids.
     * v2 stores:  settings {v:2,...}; entries {v:2, entries:[...]}; picked {v:2, id}; seen {v:2, ids:[...]};
     *             draws {v:2, draws:[...], banner}; modlog {v:2, lines:[...], clearArmedAt}.
     * migrate() takes the parsed values (undefined/null = missing; the string "\u0000unreadable" = stored text
     * that is not JSON) and returns clean v2 state plus a report. Items that cannot be read are dropped one by
     * one; everything readable is kept. */
    const UNREADABLE = '\u0000unreadable';
    function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
    function verOf(x) { return x == null ? 0 : x === UNREADABLE ? -1 : isObj(x) && Number.isInteger(x.v) ? x.v : 1; }

    function migrate(raw) {
      const r = raw || {};
      const versions = {};
      let dropped = 0;
      // settings: v1 objects are upgraded field by field (new fields get their defaults)
      versions.settings = verOf(r.settings);
      if (versions.settings > 0 && !isObj(r.settings)) versions.settings = -1;
      const settings = sanitizeSettings(isObj(r.settings) ? r.settings : null);
      // entries
      let list = [];
      const re = r.entries;
      if (Array.isArray(re)) { list = re; versions.entries = 1; }
      else if (isObj(re) && Array.isArray(re.entries)) { list = re.entries; versions.entries = verOf(re); }
      else versions.entries = re == null ? 0 : -1;
      const kept = [];
      list.forEach(function (e, i) { const x = sanitizeEntry(e, i); if (x) kept.push(x); else dropped++; });
      // picked / seen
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
      const queue = sanitizeQueue({ entries: kept, picked: picked, seen: seen });
      // draws / modlog (new in v2: anything else is unreadable)
      versions.draws = r.draws == null ? 0 : isObj(r.draws) ? verOf(r.draws) : -1;
      versions.modlog = r.modlog == null ? 0 : isObj(r.modlog) ? verOf(r.modlog) : -1;
      const draws = sanitizeDraws(r.draws);
      const modlog = sanitizeModlog(r.modlog);
      const keys = Object.keys(versions);
      const old = keys.filter(function (k) { return versions[k] === 1 || versions[k] === -1; });
      const newer = keys.filter(function (k) { return versions[k] > SCHEMA; });
      return {
        settings: settings, queue: queue, draws: draws, modlog: modlog,
        report: { versions: versions, dropped: dropped, kept: queue.entries.length, upgraded: old, newer: newer, needsWrite: old.length > 0 || dropped > 0 }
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
    function canonicalUser(u) { return String(u).toLowerCase(); }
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
    function previousWinners(draws) {
      const out = [];
      draws.draws.forEach(function (d) { d.winners.forEach(function (w) { if (out.indexOf(w.key) === -1) out.push(w.key); }); });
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
        winners: winners, manual: clampInt(d.manual, 0, 1e6, 0), by: cleanText(d.by, 60)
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
      const rows = [['time', 'seed', 'list_hash', 'list_size', 'winners_asked', 'exclude_previous_winners', 'winners', 'winner_indexes', 'manual_entries', 'by', 'list_stored', 'list']];
      draws.draws.forEach(function (d) {
        rows.push([iso(d.at), d.seed, d.listHash, String(d.size), String(d.count), d.exclude ? 'yes' : 'no',
          d.winners.map(function (w) { return w.user; }).join('; '), d.winners.map(function (w) { return String(w.index); }).join(' '),
          String(d.manual), d.by, d.users ? 'yes' : 'no', d.users ? d.users.join('\n') : '']); // list: one name per line, as hashed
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
      return { lines: lines, clearArmedAt: Number.isFinite(r.clearArmedAt) ? r.clearArmedAt : 0 };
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
      normalizeRelayUrl: normalizeRelayUrl, modCollision: modCollision, sanitizeBadges: sanitizeBadges, sanitizeEntry: sanitizeEntry, markSeen: markSeen, clearOpen: clearOpen,
      migrate: migrate, canonicalUser: canonicalUser, canonicalList: canonicalList, acceptU32: acceptU32, rejectionIndex: rejectionIndex,
      drawMessage: drawMessage, drawWinners: drawWinners, drawPool: drawPool, previousWinners: previousWinners, seedHex: seedHex,
      sanitizeDraws: sanitizeDraws, addDrawRecord: addDrawRecord, csvCell: csvCell, toCsv: toCsv, entriesCsv: entriesCsv, drawsCsv: drawsCsv,
      badgeTypes: badgeTypes, isModSender: isModSender, extractBadges: extractBadges, parseModCommand: parseModCommand, rateOk: rateOk,
      sanitizeModlog: sanitizeModlog, addModLog: addModLog, describeShape: describeShape
    };
  })();
  Core.CONST = Object.freeze({ MAX_TEXT: MAX_TEXT, MAX_ENTRIES_CAP: MAX_ENTRIES_CAP, SCHEMA: SCHEMA, DRAW_MAX_WINNERS: DRAW_MAX_WINNERS, DRAW_USERS_KEEP: DRAW_USERS_KEEP });
  root.ChatQueueCore = Core;
})(typeof window !== 'undefined' ? window : globalThis);
