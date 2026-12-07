'use strict';
/* =====================================================================
 * YOUTUBE LANE PLAYBACK: pure logic (no DOM, no network, no YouTube code).
 * Inlined into index.html as <script id="chatq-youtube">; unit tested in Node with a fake player.
 *
 *  - createPlayQueue(deps): the play-queue state machine for ONE YouTube lane. It decides what plays, when
 *    to advance and what to persist. It talks to the player only through deps.player (load, play, pause, stop,
 *    time, setVolume), and ONLY on explicit actions: first start, an entry ending, Skip, Remove of the
 *    now-playing entry, Pause/Resume, an error skip, the max play time, a click-to-start. Queue changes, chat
 *    reconnects, settings saves, storage events and sync messages call sync(), which never touches a
 *    video that is already the current one (they cannot restart or reload the player).
 *  - chooseLeader(): the one-player-per-browser rule between an overlay and an admin page.
 *  - cleanRemoteCommand(): validation of the control messages a remote/dock sends to the player's page.
 * ===================================================================== */
(function (root) {
  // YouTube IFrame Player API state codes (the player module maps real events to these).
  const ST = Object.freeze({ UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 });
  const BLOCKED_AFTER_MS = 4000;   // no PLAYING this long after a load: autoplay is blocked, ask for a click
  const ERROR_SHOW_MS = 2500;      // "can't be played here" stays this long, then the next video starts
  const SAVE_EVERY_MS = 5000;      // playback position is persisted at this rhythm
  const STALE_MS = 6000;           // a player announcement older than this does not count
  const REMOTE_ACTIONS = ['skip', 'remove', 'pause', 'resume', 'start', 'volume', 'approve', 'approveAll'];

  function createPlayQueue(deps) {
    const d = deps;
    const st = { phase: 'idle', id: null, vid: '', note: '', blocked: false, loadAt: 0, errAt: 0, err: null, pos: 0, saveAt: 0, vol: 100, resumed: false, unavail: false, loads: 0 };
    const now = d.now || Date.now;
    const player = d.player;
    function lane() { return d.lane() || {}; }
    function open() { return d.open(); }
    function changed() { if (d.onChange) d.onChange(); }
    function readTime() {
      let t = 0;
      try { t = Number(player.time()); } catch (e) { t = 0; }
      if (Number.isFinite(t) && t >= 0) st.pos = t;
      return st.pos;
    }
    function persist(paused) {
      if (!d.persist) return;
      if (!st.id) { d.persist(null); return; }
      d.persist({ id: st.id, t: Math.floor(st.pos * 10) / 10, paused: !!paused, vol: st.vol, at: now() });
      st.saveAt = now();
    }

    function begin(entry, o) {
      st.id = entry.id; st.vid = entry.vid; st.note = ''; st.err = null; st.blocked = false; st.pos = o.start || 0;
      st.loadAt = now(); st.loads++;
      if (d.markStarted) d.markStarted(entry.id);
      if (o.autoplay) { st.phase = 'loading'; player.load(entry.vid, { start: st.pos, autoplay: true }); }
      else { st.phase = o.paused ? 'paused' : 'cued'; player.load(entry.vid, { start: st.pos, autoplay: false }); }
      persist(!o.autoplay);
      changed();
    }
    // Only an entry the streamer explicitly approved is ever played (e.approved is set by Approve / Approve all / add by hand).
    // The lane's "hold" setting is not consulted here on purpose: a stored setting cannot switch approval off.
    function ok(e) { return !!e.vid && e.approved === true && !e.held; }
    function waiting(e) { return !!e.vid && !ok(e); }
    function nextEntry() { return open().find(ok) || null; }
    function idle() {
      st.id = null; st.vid = ''; st.blocked = false; st.err = null; st.pos = 0;
      const anyHeld = open().some(waiting);
      st.phase = anyHeld ? 'held' : 'idle'; st.note = '';
      persist(false);
    }

    // Called after ANY change (queue, settings, storage, sync). Idempotent. Never touches the current video.
    function sync() {
      if (st.unavail) return;
      if (st.id) {
        if (open().some(function (e) { return e.id === st.id; })) return; // still queued: leave the player alone
        // the now-playing entry was removed or finished somewhere else: explicit change, so move on
        const prev = st.phase;
        idle();
        const n = nextEntry();
        if (n) begin(n, { autoplay: true });
        else { if (prev === 'playing' || prev === 'paused' || prev === 'loading') { try { player.stop(); } catch (e) { /* ignore */ } } changed(); }
        return;
      }
      const n = nextEntry();
      if (n) { begin(n, { autoplay: true }); return; }
      const was = st.phase;
      st.phase = open().some(waiting) ? 'held' : 'idle';
      if (was !== st.phase) changed();
    }

    function finish(err) {
      const id = st.id;
      if (!id) return;
      if (d.markDone) d.markDone(id, err);
      idle();
      const n = nextEntry();
      if (n) begin(n, { autoplay: true }); else changed();
    }

    return {
      get state() { return st; },
      sync: sync,
      // Restore after a reload: only if that entry is still open in the queue (finished and removed entries never come back).
      restore: function (saved) {
        if (st.id || st.unavail || !saved || typeof saved.id !== 'string') return false;
        if (Number.isFinite(saved.vol)) st.vol = saved.vol;
        const e = open().find(function (x) { return x.id === saved.id && ok(x); });
        if (!e) return false;
        st.resumed = true;
        begin(e, { start: Number(saved.t) || 0, autoplay: !!d.autoplay && !saved.paused, paused: saved.paused === true });
        return true;
      },
      onPlayerState: function (code) {
        if (!st.id) return;
        if (code === ST.PLAYING) { st.phase = 'playing'; st.blocked = false; changed(); }
        else if (code === ST.PAUSED) { if (st.phase === 'playing') { st.phase = 'paused'; readTime(); persist(true); changed(); } }
        else if (code === ST.ENDED) finish();
      },
      onPlayerError: function (code) {
        if (!st.id) return;
        st.phase = 'error'; st.errAt = now(); st.err = Number.isFinite(code) ? code : 0; st.note = "can't be played here"; st.blocked = false;
        changed();
      },
      unavailable: function (msg) { st.unavail = true; st.phase = 'unavailable'; st.note = String(msg || 'The YouTube player could not be loaded.'); changed(); },
      skip: function () { if (st.id) finish(); },
      remove: function () {
        if (!st.id) return;
        const id = st.id;
        if (d.remove) d.remove(id);
        idle();
        const n = nextEntry();
        if (n) begin(n, { autoplay: true }); else { try { player.stop(); } catch (e) { /* ignore */ } changed(); }
      },
      pause: function () {
        if (st.phase !== 'playing' && st.phase !== 'loading') return;
        readTime(); try { player.pause(); } catch (e) { /* ignore */ }
        st.phase = 'paused'; persist(true); changed();
      },
      resume: function () {
        if (st.phase !== 'paused' && st.phase !== 'cued' && !(st.phase === 'loading' && st.blocked)) return;
        try { player.play(); } catch (e) { /* ignore */ }
        st.phase = 'loading'; st.loadAt = now(); st.blocked = false; persist(false); changed();
      },
      // A click on "Click to start / resume" (or on Resume): the first user gesture lets the browser play with sound.
      start: function () {
        if (st.phase === 'cued' || st.phase === 'paused' || (st.phase === 'loading' && st.blocked)) this.resume();
      },
      setVolume: function (v) {
        const n = Math.max(0, Math.min(100, Math.round(Number(v))));
        if (!Number.isFinite(n)) return;
        st.vol = n; try { player.setVolume(n); } catch (e) { /* ignore */ }
        persist(st.phase === 'paused' || st.phase === 'cued'); changed();
      },
      // Once a second.
      tick: function () {
        const t = now();
        if (st.phase === 'loading') {
          if (!st.blocked && t - st.loadAt > BLOCKED_AFTER_MS) { st.blocked = true; changed(); }
        } else if (st.phase === 'playing') {
          const pos = readTime();
          const mins = Number(lane().maxPlayMins) || 0;
          if (mins > 0 && pos * 1000 >= mins * 60000) { finish(); return; }
          if (t - st.saveAt >= SAVE_EVERY_MS) persist(false);
        } else if (st.phase === 'error') {
          if (t - st.errAt >= ERROR_SHOW_MS) finish(st.err == null ? 0 : st.err);
        }
      },
      // visibilitychange / pagehide: save the position now.
      flush: function () { if (st.id) { readTime(); persist(st.phase === 'paused' || st.phase === 'cued'); } },
      // What a UI (or a remote over the channel) shows.
      status: function () {
        const open1 = open();
        const cur = st.id ? open1.find(function (e) { return e.id === st.id; }) : null;
        const needsClick = st.phase === 'cued' || (st.phase === 'loading' && st.blocked);
        let label = '';
        if (st.phase === 'cued') label = st.resumed ? 'Click to resume' : 'Click to start the player';
        else if (needsClick) label = 'Click to start the player';
        else if (st.phase === 'error') label = "Can't be played here";
        else if (st.phase === 'unavailable') label = st.note;
        else if (st.phase === 'held') label = 'Waiting for your approval';
        else if (st.phase === 'idle') label = 'Nothing queued';
        else if (st.phase === 'loading') label = 'Starting...';
        else if (st.phase === 'paused') label = 'Paused';
        else if (st.phase === 'playing') label = 'Playing';
        return { phase: st.phase, id: st.id, vid: st.vid, user: cur ? cur.user : '', pos: Math.floor(st.pos), needsClick: needsClick, label: label,
          vol: st.vol, err: st.err, next: open1.filter(function (e) { return e.id !== st.id && ok(e); }).slice(0, 3).map(function (e) { return { id: e.id, user: e.user, vid: e.vid }; }) };
      }
    };
  }

  // One player per browser context. self = { hostId, role: 'overlay'|'admin' }; peers = [{ hostId, role, lane, at }] announced
  // for the SAME lane. An overlay beats an admin page; among equals the lowest hostId wins. Stale announcements are ignored.
  function chooseLeader(self, peers, now, ttl) {
    const limit = ttl == null ? STALE_MS : ttl;
    const rank = function (p) { return p.role === 'overlay' ? 0 : 1; };
    return !(peers || []).some(function (p) {
      if (!p || p.hostId === self.hostId || now - p.at > limit) return false;
      if (rank(p) !== rank(self)) return rank(p) < rank(self);
      return String(p.hostId) < String(self.hostId);
    });
  }

  // Control messages from a remote/dock. Returns a clean command or null. Only known actions; ids and numbers are bounded.
  function cleanRemoteCommand(c) {
    if (!c || typeof c !== 'object' || REMOTE_ACTIONS.indexOf(c.a) === -1) return null;
    if (typeof c.lane !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(c.lane)) return null;
    const out = { op: 'yt', lane: c.lane, a: c.a };
    if (c.a === 'volume') { const v = Number(c.v); if (!Number.isFinite(v)) return null; out.v = Math.max(0, Math.min(100, Math.round(v))); }
    if (c.a === 'approve') { if (typeof c.id !== 'string' || !c.id) return null; out.id = c.id.slice(0, 80); }
    return out;
  }

  root.ChatQYouTube = Object.freeze({ ST: ST, STALE_MS: STALE_MS, BLOCKED_AFTER_MS: BLOCKED_AFTER_MS, ERROR_SHOW_MS: ERROR_SHOW_MS, SAVE_EVERY_MS: SAVE_EVERY_MS,
    REMOTE_ACTIONS: REMOTE_ACTIONS, createPlayQueue: createPlayQueue, chooseLeader: chooseLeader, cleanRemoteCommand: cleanRemoteCommand });
})(typeof window !== 'undefined' ? window : globalThis);
