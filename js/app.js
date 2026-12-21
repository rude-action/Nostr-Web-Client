/* app.js — Nostalgic: state, router, rendering, trending, counts.
   Streams kind 1 notes from Nostr relays, aggregates replies (kind 1 + e),
   reposts (6), reactions (7) and zaps (9735), and sends NIP-57 zaps
   (LNURL-pay + signed kind 9734 zap request + invoice QR). */
(function () {
  'use strict';

  /* ================= config ================= */

  var HOME_RELAYS = [
    'wss://relay.nostr.wirednet.jp',
    'wss://nrelay.cococ.co',
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://yabu.me'
  ];
  var EXPLORE_RELAYS = [
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.nostr.band'
  ];
  var SEARCH_RELAYS = [
    'wss://relay.nostr.band',
    'wss://search.nos.today',
    'wss://relay.snort.social'
  ];
  var ALL_RELAYS = Array.from(new Set(HOME_RELAYS.concat(EXPLORE_RELAYS).concat(SEARCH_RELAYS)));

  var INITIAL_LIMIT = { home: 90, explore: 60, tag: 60, profile: 40, search: 60 };
  var MAX_FEED_EVENTS = 500;
  var MAX_RENDER = 250;
  var HASHTAG_RE = /#([\p{L}\p{N}_]+)/gu;
  var JA_KANA_RE = /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9f]/;
  var CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  var IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|avif)(\?|#|$)/i;

  /* ================= tiny DOM / util helpers ================= */

  function $(id) { return document.getElementById(id); }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v; /* only trusted markup */
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v);
      });
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }
  function svgIcon(id, cls) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('class', cls || 'ic');
    var u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    u.setAttribute('href', '#' + id);
    s.appendChild(u);
    return s;
  }
  function fmtCount(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  }
  function fmtSats(n) {
    if (n >= 1e6) return fmtCount(n);
    return n.toLocaleString(I18N.lang === 'ja' ? 'ja-JP' : 'en-US');
  }
  function timeAgo(ts) {
    var diff = Math.floor(Date.now() / 1000) - ts;
    if (diff < -300) diff = 0;
    if (diff < 60) return I18N.t('time.now');
    if (diff < 3600) return I18N.t('time.m', { n: Math.floor(diff / 60) });
    if (diff < 86400) return I18N.t('time.h', { n: Math.floor(diff / 3600) });
    if (diff < 7 * 86400) return I18N.t('time.d', { n: Math.floor(diff / 86400) });
    return new Date(ts * 1000).toLocaleDateString(I18N.lang === 'ja' ? 'ja-JP' : 'en-US', { month: 'short', day: 'numeric' });
  }
  function lsGet(key, fallback) {
    try {
      var v = localStorage.getItem('vyral.' + key);
      return v == null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem('vyral.' + key, JSON.stringify(val)); } catch (e) { /* ignore */ }
  }
  /* rescue path: if a session-scoped identity from the sessionStorage build is
     still alive in this tab, persist it so closing the tab keeps the login */
  (function () {
    ['me', 'nsec'].forEach(function (k) {
      if (lsGet(k, null) == null) {
        try {
          var v = sessionStorage.getItem('vyral.' + k);
          if (v != null && v !== 'null') localStorage.setItem('vyral.' + k, v);
        } catch (e) { /* ignore */ }
      }
    });
  })();
  function shortNpub(pk) {
    var npub = Nostr.npubFromPubkey(pk);
    return npub ? npub.slice(0, 10) + '…' + npub.slice(-4) : pk.slice(0, 8) + '…';
  }
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.hidden = true; }, 1700);
  }
  function copyText(s) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s).then(function () { toast(I18N.t('toast.copied')); }, function () { toast(I18N.t('toast.copied')); });
    } else {
      var ta = el('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = s;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast(I18N.t('toast.copied')); } catch (e) { /* ignore */ }
      document.body.removeChild(ta);
    }
  }
  function isJapanese(text) {
    if (JA_KANA_RE.test(text)) return true;
    var m = text.match(CJK_RE);
    return !!m && m.length >= 2;
  }

  /* ================= state ================= */

  var state = {
    route: { view: 'home' },
    viewSeq: 0,
    feeds: new Map(),          /* feedKey -> feed object */
    cache: new Map(),          /* id -> event (for quotes/threads) */
    counts: new Map(),         /* id -> {replies,reposts,reactions,zaps,zappers,reactors,reposters} */
    profiles: new Map(lsGet('profiles', []).map(function (p) { return [p.pk, p]; })),
    profileSaveTimer: null,
    nip05Cache: lsGet('nip05', {}),
    muted: new Set(lsGet('muted', [])),
    trend: new Map(),          /* tag -> score */
    quotePending: new Set(),
    countsQueue: [],
    countsTimer: null,
    paused: !!lsGet('paused', false),
    me: lsGet('me', null),                /* joined pubkey via NIP-07 */
    myReactions: lsGet('myReactions', {}),/* eventId -> '+' | '-' */
    myReactionsTs: lsGet('myReactionsTs', {}),/* eventId -> created_at of the newest known reaction (cross-client merge) */
    myReposts: lsGet('myReposts', {}),    /* eventId -> 1 (kind 6 sent) */
    nsec: lsGet('nsec', null),            /* site-local key (no extension) */
    skin: lsGet('skin', 'sky'),
    viewMode: lsGet('viewMode', 'grid'), /* 'list' | 'grid' (masonry) — default: masonry */
    searchMedia: lsGet('searchMedia', false), /* search: filter results to posts with media */
    circleMode: lsGet('circleMode', 'following') /* circle: 'following' | 'mutual' */
  };

  var pool = new Nostr.RelayPool(ALL_RELAYS);

  /* ================= NIP-65 outbox: the user's own relay list =================
     Other clients (phone apps etc.) read/write the logged-in account's events
     on the relays of its kind 10002 list. Merging that list into the pool keeps
     posts / reactions / DMs / follows in sync across devices and clients. */

  var MY_RELAY_CAP = 8; /* extra sockets cap — mobile-friendly */
  var myRelayList = { read: [], write: [], ts: 0 }; /* latest kind 10002 of state.me */
  var peerInboxCache = new Map(); /* pk -> { urls: [], ts: ms } — NIP-17 kind 10050 */

  /* fixed relays + the user's NIP-65 relays, deduped */
  function syncRelays() {
    return Array.from(new Set(ALL_RELAYS.concat(myRelayList.read, myRelayList.write)));
  }

  function addMyRelays(urls) {
    Array.from(new Set(urls || [])).forEach(function (url) { pool.addRelay(url); });
  }

  /* merge a fetched kind 10002 into the pool and re-subscribe the user listeners */
  function applyMyRelayList(ev) {
    var read = [], write = [], seen = {};
    (ev.tags || []).forEach(function (t) {
      if (!t || t[0] !== 'r' || typeof t[1] !== 'string') return;
      var url = t[1].trim().replace(/\/+$/, '');
      if (!/^wss:\/\/.+/.test(url) || seen[url] || ALL_RELAYS.indexOf(url) !== -1) return;
      seen[url] = 1;
      var mode = t[2]; /* 'read' | 'write' | none = both */
      if (!mode || mode === 'read') read.push(url);
      if (!mode || mode === 'write') write.push(url);
    });
    myRelayList = {
      read: read.slice(0, MY_RELAY_CAP),
      write: write.slice(0, MY_RELAY_CAP),
      ts: ev.created_at
    };
    lsSet('myrelays', myRelayList);
    addMyRelays(myRelayList.read.concat(myRelayList.write));
    /* re-run the listeners that captured an explicit relay set at creation */
    startNotifs();
    dm.relayAnnounced = false; /* re-announce the inbox on the merged set */
    syncMyReactions();
  }

  /* load the cached list at once, then refresh from the relays in background */
  function loadMyRelayList() {
    if (!state.me) return;
    var saved = lsGet('myrelays', null);
    if (saved && Array.isArray(saved.read)) {
      myRelayList = {
        read: (saved.read || []).slice(0, MY_RELAY_CAP),
        write: (saved.write || []).slice(0, MY_RELAY_CAP),
        ts: saved.ts || 0
      };
      addMyRelays(myRelayList.read.concat(myRelayList.write));
    }
    var best = null;
    pool.sub([{ kinds: [10002], authors: [state.me], limit: 5 }], {
      relays: ALL_RELAYS, timeoutMs: 8000,
      onevent: function (ev) { if (!best || ev.created_at > best.created_at) best = ev; }
    });
    setTimeout(function () {
      if (!best || best.created_at <= myRelayList.ts) return;
      applyMyRelayList(best);
    }, 8500);
  }

  /* ---- my reactions, unified across clients ----
     state.myReactions is local-only by nature; merge the account's kind 7
     events from the relays so reactions made on the phone light up here too,
     and the newest event per note wins on both sides. */

  function mergeMyReactionEvent(ev) {
    if (!state.me || ev.pubkey !== state.me) return false;
    var targets = targetsOfEvent(ev);
    if (!targets.length) return false;
    var tid = targets[targets.length - 1]; /* the reacted note (single-tag reactions are the norm) */
    if ((state.myReactionsTs[tid] || 0) >= ev.created_at) return false;
    var val = ev.content === '-' ? '-' : '+';
    state.myReactions[tid] = val;
    state.myReactionsTs[tid] = ev.created_at;
    lsSet('myReactions', state.myReactions);
    lsSet('myReactionsTs', state.myReactionsTs);
    updateHeartDom(tid);
    return true;
  }

  function syncMyReactions() {
    if (!state.me) return;
    pool.sub([{ kinds: [7], authors: [state.me], limit: 500 }], {
      relays: syncRelays(), timeoutMs: 10000,
      onevent: mergeMyReactionEvent
    });
  }

  /* publish a gift wrap to the peer's NIP-17 inbox relays (kind 10050),
     so clients that only watch their own inbox relays receive it */
  function sendWrapToPeerInbox(pk, wrap) {
    var c = peerInboxCache.get(pk);
    if (c) { pool.publishTo(c.urls, wrap); return; }
    pool.sub([{ kinds: [10050], authors: [pk], limit: 1 }], {
      relays: ALL_RELAYS, timeoutMs: 4000,
      onevent: function (ev) {
        var urls = (ev.tags || []).filter(function (t) {
          return t && t[0] === 'relay' && /^wss:\/\/.+/.test(t[1] || '');
        }).map(function (t) { return t[1]; }).slice(0, 4);
        if (urls.length) {
          peerInboxCache.set(pk, { urls: urls, ts: Date.now() });
          pool.publishTo(urls, wrap);
        }
      }
    });
  }
  pool.onstatus = renderRelayStatus;

  /* ================= profiles (kind 0) ================= */

  function getProfile(pk) { return state.profiles.get(pk) || null; }

  function queueProfileSave() {
    clearTimeout(state.profileSaveTimer);
    state.profileSaveTimer = setTimeout(function () {
      var arr = [];
      state.profiles.forEach(function (p) { arr.push(p); });
      lsSet('profiles', arr.slice(-500));
    }, 1500);
  }

  var profilePending = new Set();
  var profileTimer = null;
  function fetchProfiles(pubkeys) {
    var missing = pubkeys.filter(function (pk) {
      return !state.profiles.has(pk) && !profilePending.has(pk);
    });
    missing.forEach(function (pk) { profilePending.add(pk); });
    if (!missing.length) return;
    clearTimeout(profileTimer);
    profileTimer = setTimeout(function () {
      var batch = Array.from(profilePending).slice(0, 60);
      batch.forEach(function (pk) { profilePending.delete(pk); });
      if (!batch.length) return;
      pool.sub([{ kinds: [0], authors: batch }], {
        timeoutMs: 8000,
        onevent: function (ev) {
          var meta;
          try { meta = JSON.parse(ev.content); } catch (e) { return; }
          if (!meta || typeof meta !== 'object') return;
          var prev = state.profiles.get(ev.pubkey);
          if (prev && prev.ts > ev.created_at) return;
          var rec = { pk: ev.pubkey, ts: ev.created_at, name: meta.name || '', display_name: meta.display_name || '', about: meta.about || '', picture: meta.picture || '', banner: meta.banner || '', nip05: meta.nip05 || '', website: meta.website || '', lud16: meta.lud16 || meta.lud06 || '' };
          state.profiles.set(ev.pubkey, rec);
          queueProfileSave();
          updatePostHeaders(ev.pubkey);
          verifyNip05(rec);
          if (state.route.view === 'profile') updateProfileHead(ev.pubkey);
          if (people.open && people.rows.has(ev.pubkey)) renderPeopleList();
          if (state.route.view === 'dm') renderDMList();
          else if (state.route.view === 'dmthread') renderDMThread();
          else if (state.route.view === 'group') renderGroupChat();
        }
      });
      /* anything still pending (beyond batch) -> next tick */
      if (profilePending.size) fetchProfiles([]);
    }, 150);
  }

  function profileName(p) {
    if (!p) return '';
    return (p.display_name || p.name || '').trim();
  }

  function updatePostHeaders(pk) {
    var p = getProfile(pk);
    document.querySelectorAll('.post[data-author="' + pk + '"]').forEach(function (li) {
      var nameEl = li.querySelector('.p-name');
      if (nameEl) nameEl.textContent = profileName(p) || shortNpub(pk);
      var nipEl = li.querySelector('.p-nip05');
      if (nipEl && p && p.nip05) {
        nipEl.textContent = p.nip05;
        nipEl.title = p.nip05;
      }
      var av = li.querySelector('.avatar-col');
      if (av && p && p.picture) {
        var img = av.querySelector('img.avatar');
        if (!img) {
          var link = av.querySelector('a');
          if (!link) {
            link = el('a', { href: '#/p/' + pk, 'aria-label': 'profile' });
            link.addEventListener('click', function (e) {
              e.preventDefault();
              e.stopPropagation();
              if (pk === state.me) goHash('#/p/' + pk);
              else openUserMenu(pk, link);
            });
            av.innerHTML = '';
            av.appendChild(link);
          }
          link.innerHTML = '';
          img = el('img', { class: 'avatar', alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
          img.onerror = function () { avatarFallback(img, pk); };
          link.appendChild(img);
        }
        if (img.getAttribute('src') !== p.picture) img.src = p.picture;
      }
      var zapBtn = li.querySelector('.count-btn.zap');
      if (zapBtn && p && p.lud16) zapBtn.classList.add('zappable');
    });
  }

  function avatarFallback(img, pk) {
    var holder = img.closest('.avatar-col');
    var hue = parseInt(pk.slice(0, 4), 16) % 360;
    var p = getProfile(pk);
    var letter = ((profileName(p) || shortNpub(pk))[0] || '?').toUpperCase();
    var fb = el('div', {
      class: 'avatar-fallback',
      style: 'background:hsl(' + hue + ',52%,44%)'
    }, [letter]);
    var mount = holder ? holder.querySelector('a') : null;
    if (mount) {
      img.remove();
      if (!holder.querySelector('.avatar-fallback')) mount.appendChild(fb);
    } else {
      img.replaceWith(fb); /* profile head and other avatars without a link wrapper */
    }
  }

  /* ---- NIP-05 verification (best effort, cached 48h) ---- */
  function verifyNip05(rec) {
    if (!rec.nip05 || rec.nip05.indexOf('@') < 0) return;
    var cached = state.nip05Cache[rec.nip05];
    var now = Date.now();
    if (cached && now - cached.ts < 48 * 3600e3) { applyNip05(rec, cached.ok); return; }
    var parts = rec.nip05.split('@');
    var name = parts[0] || '_';
    var domain = parts[1];
    if (!domain || domain.indexOf('.') < 0) return;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4500) : null;
    fetch('https://' + domain + '/.well-known/nostr.json?name=' + encodeURIComponent(name), ctrl ? { signal: ctrl.signal } : {})
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var ok = !!(j && j.names && j.names[name] === rec.pk);
        state.nip05Cache[rec.nip05] = { ok: ok, ts: Date.now() };
        lsSet('nip05', state.nip05Cache);
        applyNip05(rec, ok);
      })
      .catch(function () { /* leave unverified */ })
      .finally(function () { if (timer) clearTimeout(timer); });
  }
  function applyNip05(rec, ok) {
    rec.nip05Ok = ok;
    if (ok) updatePostHeaders(rec.pk);
    if (state.route.view === 'profile') updateProfileHead(rec.pk);
  }

  /* ================= trending ================= */

  function trendRecord(ev) {
    var seen = new Set();
    var m;
    HASHTAG_RE.lastIndex = 0;
    while ((m = HASHTAG_RE.exec(ev.content)) !== null) {
      var tag = m[1].toLowerCase();
      if (tag.length > 40 || seen.has(tag)) continue;
      seen.add(tag);
      state.trend.set(tag, (state.trend.get(tag) || 0) + 1);
    }
    if (state.trend.size > 800) {
      var entries = Array.from(state.trend.entries()).sort(function (a, b) { return a[1] - b[1]; });
      for (var i = 0; i < 300; i++) state.trend.delete(entries[i][0]);
    }
  }
  function trendTick() {
    state.trend.forEach(function (v, k) {
      var nv = v * 0.994;
      if (nv < 0.05) state.trend.delete(k); else state.trend.set(k, nv);
    });
    renderTrending();
  }
  function renderTrending() {
    var list = $('trending-list');
    list.innerHTML = '';
    var top = Array.from(state.trend.entries()).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 8);
    $('trend-none').hidden = top.length > 0;
    top.forEach(function (pair, i) {
      var n = Math.round(pair[1]);
      if (n < 1) return;
      list.appendChild(el('li', {}, [el('a', {
        class: 'trend-row', href: '#/tag/' + encodeURIComponent(pair[0])
      }, [
        el('div', { class: 'trend-rank', text: String(i + 1) }),
        el('span', { class: 'trend-tag', text: '#' + pair[0] }),
        el('span', { class: 'trend-count', text: fmtCount(n) })
      ])]));
    });
  }

  /* ================= content rendering ================= */

  function urlDisplay(u) {
    var s = u.replace(/^https?:\/\//, '');
    return s.length > 60 ? s.slice(0, 28) + '…' + s.slice(-24) : s;
  }

  function youtubeId(u) {
    var m = u.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/))([\w-]{11})/);
    return m ? m[1] : null;
  }
  function vimeoId(u) {
    var m = u.match(/vimeo\.com\/(\d+)/);
    return m ? m[1] : null;
  }
  function spotifyTarget(u) {
    var m = u.match(/open\.spotify\.com\/(track|album|playlist|episode|show)\/(\w+)/);
    return m ? { type: m[1], id: m[2] } : null;
  }

  /* Renders event content into safe DOM. Returns {body, media, embeds}. */
  function renderContent(ev) {
    var body = el('div', { class: 'post-body' });
    var media = [];   /* image urls */
    var embeds = [];  /* {type,id,url} */

    /* imeta (NIP-92) images first */
    (ev.tags || []).forEach(function (t) {
      if (t[0] === 'imeta' && typeof t[1] === 'string') {
        var mm = t[1].match(/(?:^|\s)url (\S+)(?:\s|$)/);
        if (mm && /^https?:\/\//.test(mm[1])) media.push(mm[1]);
      }
    });

    var text = ev.content || '';
    var RE = new RegExp('(https?://[^\\s<>"「」『（）()【】\\]]+)|(?:^|(?<=\\s))#\\[([0-9]+)\\]|(?:^|(?<=\\s))#([\\p{L}\\p{N}_]+)|(?:^|(?<=\\s))(?:nostr:)?((?:npub|note|nevent|nprofile)1[' + Nostr.CHARS + ']{20,})', 'gu');
    var lastIdx = 0, m;
    while ((m = RE.exec(text)) !== null) {
      if (m.index > lastIdx) body.appendChild(document.createTextNode(text.slice(lastIdx, m.index)));
      lastIdx = m.index + m[0].length;
      if (m[1]) {
        /* URL */
        var url = m[1].replace(/[.,;:!?…。、）)\]}'"]+$/, '');
        var trail = m[1].slice(url.length);
        if (IMAGE_EXT_RE.test(url)) {
          if (media.indexOf(url) < 0) media.push(url);
        } else {
          var yt = youtubeId(url), vm = vimeoId(url), sp = spotifyTarget(url);
          if (yt) embeds.push({ type: 'youtube', id: yt, url: url });
          else if (vm) embeds.push({ type: 'vimeo', id: vm, url: url });
          else if (sp) embeds.push({ type: 'spotify', id: sp.id, sub: sp.type, url: url });
          else body.appendChild(el('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', text: urlDisplay(url) }));
        }
        if (trail) body.appendChild(document.createTextNode(trail));
      } else if (m[2] !== undefined && m[2] !== '') {
        /* #[n] index tag (NIP-08) */
        var tag = (ev.tags || [])[+m[2]];
        if (tag && tag[0] === 'p') {
          body.appendChild(profileLink(tag[1], '@' + shortNpub(tag[1])));
        } else if (tag && tag[0] === 'e') {
          body.appendChild(el('a', { href: '#/e/' + tag[1], text: '@' + tag[1].slice(0, 8) + '…' }));
        } else {
          body.appendChild(document.createTextNode(m[0]));
        }
      } else if (m[3]) {
        /* hashtag */
        body.appendChild(buildHashtagLink(m[3]));
      } else if (m[4]) {
        /* bech32 entity in text */
        var bech = m[4];
        var pk = Nostr.pubkeyFromNpub(bech);
        if (pk) body.appendChild(profileLink(pk, '@' + shortNpub(pk)));
        else {
          var nid = Nostr.idFromNote(bech);
          var target = nid ? '#/e/' + nid : 'https://njump.me/' + bech;
          body.appendChild(el('a', { href: target, target: nid ? null : '_blank', rel: 'noopener noreferrer', text: bech.slice(0, 16) + '…' }));
        }
      }
    }
    if (lastIdx < text.length) body.appendChild(document.createTextNode(text.slice(lastIdx)));
    return { body: body, media: media.slice(0, 4), embeds: embeds.slice(0, 2) };
  }

  function profileLink(pk, label) {
    var a = el('a', { href: '#/p/' + pk, text: label || ('@' + shortNpub(pk)) });
    a.addEventListener('click', function (e) { e.stopPropagation(); });
    return a;
  }

  function buildHashtagLink(raw) {
    var tag = raw.toLowerCase();
    var a = el('a', { class: 'hashtag', href: '#/tag/' + encodeURIComponent(tag), text: '#' + raw });
    a.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      openTagMenu(tag, a);
    });
    return a;
  }

  function buildEmbed(e) {
    var labels = { youtube: 'YouTube', vimeo: 'Vimeo', spotify: 'Spotify' };
    function load() {
      var frame;
      if (e.type === 'youtube') frame = el('iframe', { src: 'https://www.youtube-nocookie.com/embed/' + e.id + '?autoplay=1', allow: 'autoplay; encrypted-media; picture-in-picture', allowfullscreen: '' });
      else if (e.type === 'vimeo') frame = el('iframe', { src: 'https://player.vimeo.com/video/' + e.id, allow: 'autoplay; fullscreen', allowfullscreen: '' });
      else {
        frame = el('iframe', { src: 'https://open.spotify.com/embed/' + e.sub + '/' + e.id, allow: 'encrypted-media' });
      }
      var holder = el('div', { class: 'embed-frame' + (e.type === 'spotify' ? ' tall' : '') });
      holder.appendChild(frame);
      card.replaceWith(holder);
    }
    var card = el('button', {
      class: 'embed-card', type: 'button',
      onclick: function (ev) {
        ev.stopPropagation();
        openLayerMenu(ev.currentTarget, [
          { icon: 'i-play', label: I18N.t('menu.play') + ' · ' + (labels[e.type] || 'Embed'), fn: load },
          { icon: 'i-copy', label: I18N.t('menu.copyLink'), fn: function () { copyText(e.url); } },
          { sep: true },
          { icon: 'i-external', label: I18N.t('menu.openTab'), fn: function () { window.open(e.url, '_blank', 'noopener'); } }
        ]);
      }
    }, [
      svgIcon('i-play'),
      el('div', { class: 'meta' }, [
        el('div', { class: 'label', text: labels[e.type] || 'Embed' }),
        el('div', { class: 'url', text: urlDisplay(e.url) })
      ])
    ]);
    return card;
  }

  /* ================= post card ================= */

  function renderPost(ev, opts) {
    opts = opts || {};
    var pk = ev.pubkey;
    var p = getProfile(pk);
    var npub = Nostr.npubFromPubkey(pk) || pk;

    var li = el('li', {
      class: 'post' + (opts.indent ? ' indent' : '') + (opts.animate ? ' enter' : '') + (opts.grid ? ' grid-card' : '')
    });
    li.dataset.id = ev.id;
    li.dataset.author = pk;

    /* avatar col */
    var avatarLink = el('a', { href: '#/p/' + pk, 'aria-label': 'profile' });
    avatarLink.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (pk === state.me) goHash('#/p/' + pk);
      else openUserMenu(pk, avatarLink);
    });
    if (p && p.picture) {
      var img = el('img', { class: 'avatar', alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.onerror = function () { avatarFallback(img, pk); };
      img.src = p.picture;
      avatarLink.appendChild(img);
    } else {
      var hue = parseInt(pk.slice(0, 4), 16) % 360;
      avatarLink.appendChild(el('div', {
        class: 'avatar-fallback',
        style: 'background:hsl(' + hue + ',52%,44%)'
      }, [((profileName(p) || shortNpub(pk))[0] || '?').toUpperCase()]));
    }

    /* head */
    var head = el('div', { class: 'post-head' }, [
      el('a', { class: 'p-name', href: '#/p/' + pk }, [
        el('bdi', { text: profileName(p) || shortNpub(pk) })
      ]),
      p && p.nip05Ok ? svgIcon('i-verify', 'ic p-verify') : null,
      el('span', {
        class: 'p-nip05', title: npub, text: p && p.nip05 ? p.nip05 : shortNpub(pk),
        onclick: function (e) {
          e.stopPropagation();
          if (pk === state.me) goHash('#/p/' + pk);
          else openUserMenu(pk, e.currentTarget);
        }
      }),
      el('span', { class: 'spacer' }),
      el('a', { class: 'post-time', href: '#/e/' + ev.id, 'data-ts': ev.created_at, title: new Date(ev.created_at * 1000).toLocaleString(), text: timeAgo(ev.created_at) }),
      el('button', {
        class: 'more-btn', 'aria-label': 'more', title: '⋯',
        onclick: function (e) { e.stopPropagation(); openPostMenu(ev, e.currentTarget); }
      }, [svgIcon('i-more')])
    ]);
    head.querySelector('.p-name').addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (pk === state.me) goHash('#/p/' + pk);
      else openUserMenu(pk, e.currentTarget);
    });
    head.querySelector('.post-time').addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      openPostMenu(ev, e.currentTarget);
    });

    /* content parts */
    var parts = renderContent(ev);
    var contentHolder = el('div');

    /* content-warning (NIP-36) */
    var cw = (ev.tags || []).find(function (t) { return t[0] === 'content-warning'; });
    if (cw) {
      var reason = typeof cw[1] === 'string' && cw[1] ? cw[1] : null;
      var inner = el('div');
      inner.appendChild(parts.body);
      parts.embeds.forEach(function (e) { inner.appendChild(buildEmbed(e)); });
      appendMediaGrid(inner, parts.media);
      var sens = el('div', { class: 'sens' }, [
        el('div', { class: 'body' }, [
          el('div', { class: 'label', text: I18N.t('sens.title') }),
          reason ? el('div', { class: 'reason', text: '“' + reason + '”' }) : null,
          el('button', {
            class: 'reveal', text: I18N.t('sens.show'),
            onclick: function (e) {
              e.stopPropagation();
              sens.replaceWith(inner);
            }
          })
        ])
      ]);
      contentHolder.appendChild(sens);
    } else {
      contentHolder.appendChild(parts.body);
      parts.embeds.forEach(function (e) { contentHolder.appendChild(buildEmbed(e)); });
      appendMediaGrid(contentHolder, parts.media);
    }

    /* long content clamp (grid cards clamp via CSS instead) */
    if ((ev.content || '').length > 640 && !opts.grid) {
      parts.body.classList.add('clamped');
      contentHolder.insertBefore(el('button', {
        class: 'show-more', text: I18N.t('feed.showMore'),
        onclick: function (e) {
          e.stopPropagation();
          parts.body.classList.remove('clamped');
          e.currentTarget.remove();
        }
      }), contentHolder.firstChild === parts.body ? contentHolder.children[1] : null);
    }

    /* quote (NIP-18 q tag) */
    var qTag = (ev.tags || []).find(function (t) { return t[0] === 'q'; });
    if (qTag && /^[0-9a-f]{64}$/.test(qTag[1] || '')) contentHolder.appendChild(buildQuoteBox(qTag[1]));

    /* footer counts */
    var foot = el('div', { class: 'post-foot' }, [
      el('button', {
        class: 'count-btn reply', title: I18N.t('post.reply'),
        onclick: function (e) { e.stopPropagation(); goHash('#/e/' + ev.id); }
      }, [svgIcon('i-reply'), countSpan(ev.id, 'replies')]),
      el('button', {
        class: 'count-btn repost' + (state.myReposts[ev.id] ? ' on' : ''),
        title: I18N.t('post.repost'),
        onclick: function (e) { e.stopPropagation(); onRepostClick(ev, e.currentTarget); }
      }, [svgIcon('i-repost'), countSpan(ev.id, 'reposts')]),
      el('button', {
        class: 'count-btn react' + (state.myReactions[ev.id] === '+' ? ' on' : ''),
        title: I18N.t('post.like'),
        onclick: function (e) { e.stopPropagation(); onHeartClick(ev); }
      }, [svgIcon('i-heart'), countSpan(ev.id, 'reactions')]),
      el('button', {
        class: 'count-btn zap', title: I18N.t('post.zap'),
        onclick: function (e) { e.stopPropagation(); openZapDialog({ ev: ev }); }
      }, [svgIcon('i-zap'), countSpan(ev.id, 'zaps')])
    ]);

    var main = el('div', { class: 'post-main' }, [head, contentHolder, foot]);
    li.appendChild(el('div', { class: 'cols' }, [el('div', { class: 'avatar-col' }, [avatarLink]), main]));

    /* whole-card click -> post menu (links/buttons keep their own behavior) */
    li.addEventListener('click', function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('a, button')) return;
      openPostMenu(ev, li);
    });
    return li;
  }

  function countSpan(id, kind) {
    var s = el('span', { class: 'count-n' });
    s.dataset.cid = id;
    s.dataset.ckind = kind;
    var c = state.counts.get(id);
    if (c) s.textContent = fmtFor(kind, c[kind] || 0);
    return s;
  }
  function fmtFor(kind, n) {
    return kind === 'zaps' ? fmtSats(n) : fmtCount(n);
  }

  function appendMediaGrid(holder, urls) {
    if (!urls || !urls.length) return;
    var grid = el('div', { class: 'media-grid n' + Math.min(urls.length, 4) });
    urls.forEach(function (u) {
      var im = el('img', { src: u, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      im.addEventListener('click', function (e) {
        e.stopPropagation();
        $('lightbox-img').src = u;
        $('lightbox').hidden = false;
      });
      grid.appendChild(im);
    });
    holder.appendChild(grid);
  }

  /* ---- quote box ---- */
  function buildQuoteBox(id) {
    var box = el('div', { class: 'quote-box' });
    box.dataset.quote = id;
    fillQuoteBox(box, id);
    box.addEventListener('click', function (e) {
      e.stopPropagation();
      var t = e.target;
      if (t && t.closest && t.closest('a')) return; /* inner links keep their navigation */
      var qev = state.cache.get(id) || findInFeeds(id);
      if (qev) openPostMenu(qev, box);
      else location.hash = '#/e/' + id;
    });
    return box;
  }
  function fillQuoteBox(box, id) {
    box.innerHTML = '';
    var cached = state.cache.get(id) || findInFeeds(id);
    if (cached) {
      state.cache.set(id, cached);
      renderQuoteInner(box, cached);
      return;
    }
    box.appendChild(el('div', { class: 'quote-loading', text: I18N.t('quoted.loading') }));
    if (state.quotePending.has(id)) return;
    state.quotePending.add(id);
    var done = false;
    pool.sub([{ ids: [id] }], {
      relays: ALL_RELAYS, timeoutMs: 7000,
      onevent: function (ev) {
        if (done) return;
        done = true;
        state.cache.set(id, ev);
        document.querySelectorAll('.quote-box[data-quote="' + id + '"]').forEach(function (b) { renderQuoteInner(b, ev); });
      }
    });
    setTimeout(function () {
      state.quotePending.delete(id);
      if (!done) document.querySelectorAll('.quote-box[data-quote="' + id + '"]').forEach(function (b) {
        if (b.querySelector('.quote-loading')) {
          b.innerHTML = '';
          b.appendChild(el('div', { class: 'quote-unavailable', text: I18N.t('quoted.unavailable') }));
        }
      });
    }, 7500);
  }
  function renderQuoteInner(box, ev) {
    box.innerHTML = '';
    var p = getProfile(ev.pubkey);
    var qn = el('a', { class: 'qn', href: '#/p/' + ev.pubkey }, [el('bdi', { text: profileName(p) || shortNpub(ev.pubkey) })]);
    qn.addEventListener('click', function (e) { e.stopPropagation(); });
    var headRow = el('div', { class: 'quote-head' }, [
      qn,
      el('span', { class: 'qt', text: ' · ' + timeAgo(ev.created_at) })
    ]);
    if (ev.kind === 6) {
      var eTag = (ev.tags || []).find(function (t) { return t[0] === 'e'; });
      box.appendChild(el('div', { class: 'quote-body', text: '🔁' }));
      if (eTag) box.appendChild(buildQuoteBox(eTag[1]));
      box.insertBefore(headRow, box.firstChild);
      return;
    }
    var parts = renderContent(ev);
    var bodyWrap = el('div', { class: 'quote-body' });
    bodyWrap.appendChild(parts.body);
    box.appendChild(headRow);
    box.appendChild(bodyWrap);
    if (parts.media.length) appendMediaGrid(box, parts.media.slice(0, 1));
  }
  function findInFeeds(id) {
    var r = null;
    state.feeds.forEach(function (f) {
      if (!r && f.events.has(id)) r = f.events.get(id);
    });
    return r;
  }

  /* ================= counts (replies / reposts / reactions / zaps) ================= */

  function targetsOfEvent(ev) {
    /* Which note ids does this event refer to? Prefer NIP-10 markers, else last e tag. */
    var eTags = (ev.tags || []).filter(function (t) { return t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] || ''); });
    if (!eTags.length) return [];
    var marked = eTags.filter(function (t) { return t[3] === 'reply' || t[3] === 'root'; }).map(function (t) { return t[1]; });
    return marked.length ? marked : [eTags[eTags.length - 1][1]];
  }

  function ensureCounts(ids) {
    ids.forEach(function (id) {
      if (!state.counts.has(id) && state.countsQueue.indexOf(id) < 0) state.countsQueue.push(id);
    });
    clearTimeout(state.countsTimer);
    state.countsTimer = setTimeout(runCounts, 350);
  }

  function runCounts() {
    var ids = state.countsQueue.splice(0, 20);
    if (!ids.length) return;
    ids.forEach(function (id) { if (!state.counts.has(id)) state.counts.set(id, { replies: 0, reposts: 0, reactions: 0, zaps: 0, reactors: {}, reposters: {} }); });
    var seen = {}; /* the same event arrives once per relay that stores it — count it once */
    pool.sub([{ kinds: [1, 6, 7, 9735], '#e': ids, limit: 400 }], {
      timeoutMs: 9000,
      onevent: function (ev) {
        if (seen[ev.id]) return;
        seen[ev.id] = 1;
        var targets = targetsOfEvent(ev);
        var bolt = (ev.tags || []).find(function (t) { return t[0] === 'bolt11'; });
        targets.forEach(function (tid) {
          var c = state.counts.get(tid);
          if (!c) return;
          if (ev.kind === 1) c.replies++;
          else if (ev.kind === 6) {
            if (!c.reposters[ev.pubkey]) { c.reposters[ev.pubkey] = 1; c.reposts++; }
          } else if (ev.kind === 7) {
            if (ev.content === '-') return; /* undo reaction (NIP-25): not a count */
            if (!c.reactors[ev.pubkey]) { c.reactors[ev.pubkey] = 1; c.reactions++; }
          } else if (ev.kind === 9735 && bolt) {
            c.zaps += zapSats(bolt[1] || '');
          }
          updateCountDom(tid);
        });
      },
      oneose: function () { /* keep window open until timeout for stragglers */ }
    });
    if (state.countsQueue.length) runCounts();
  }

  function zapSats(invoice) {
    var m = invoice.match(/^lnbc(\d+)([munp])?/i);
    if (!m) return 0;
    var digits = parseInt(m[1], 10);
    var mult = (m[2] || '').toLowerCase();
    var msat = mult === 'm' ? digits * 1e8 : mult === 'u' ? digits * 1e5 : mult === 'n' ? digits * 1e2 : mult === 'p' ? digits / 10 : digits * 1e11;
    return Math.round(msat / 1000);
  }

  function updateCountDom(id) {
    var c = state.counts.get(id);
    if (!c) return;
    document.querySelectorAll('.count-n[data-cid="' + id + '"]').forEach(function (s) {
      var v = c[s.dataset.ckind] || 0;
      s.textContent = v > 0 ? fmtFor(s.dataset.ckind, v) : '';
    });
  }

  /* ================= feeds ================= */

  function feedKeyFor(route) {
    switch (route.view) {
      case 'home': return 'home';
      case 'explore': return 'explore';
      case 'tag': return 'tag:' + route.tag;
      case 'profile': return 'profile:' + (route.pubkey || route.key);
      case 'search': return 'search:' + route.q;
      case 'thread': return 'thread:' + route.id;
      case 'reactions': return 'reactions';
      case 'notifications': return 'notifications';
      case 'dm': return 'dm';
      case 'dmthread': return 'dm:' + route.pk;
      case 'group': return 'group:' + route.id;
      case 'circle': return 'circle';
      case 'archive': return 'archive:' + (route.pubkey || '') + ':' + route.date + ':' + route.span;
    }
    return 'home';
  }
  function relaysFor(feedKey) {
    if (feedKey === 'home') return HOME_RELAYS;
    if (feedKey === 'explore' || feedKey.indexOf('tag:') === 0) return EXPLORE_RELAYS;
    if (feedKey.indexOf('search:') === 0) return SEARCH_RELAYS;
    return ALL_RELAYS;
  }
  /* image search: does this event render an attachment? (same criteria as
     renderContent: imeta url tags or an image-extension URL in the body) */
  function hasImage(ev) {
    var tags = ev.tags || [];
    for (var i = 0; i < tags.length; i++) {
      var t = tags[i];
      if (t && t[0] === 'imeta' && typeof t[1] === 'string') {
        var mm = t[1].match(/(?:^|\s)url (\S+)(?:\s|$)/);
        if (mm && /^https?:\/\//.test(mm[1])) return true;
      }
    }
    var RE = /https?:\/\/[^\s<>"「」『（）()【】\]]+/g;
    var text = ev.content || '';
    var m;
    while ((m = RE.exec(text)) !== null) {
      var url = m[0].replace(/[.,;:!?…。、）)\]}'"]+$/, '');
      if (IMAGE_EXT_RE.test(url)) return true;
    }
    return false;
  }

  function passGate(feedKey, ev) {
    if (state.muted.has(ev.pubkey)) return false;
    if (ev.created_at > Math.floor(Date.now() / 1000) + 300) return false;
    if (feedKey === 'home') return isJapanese(ev.content || '');
    if (feedKey.indexOf('search:') === 0) {
      /* NIP-50 matching is relay-defined (often fuzzy) and relays that ignore
         the search field reply with the latest notes — verify locally so only
         posts actually containing the query reach the feed */
      if (!matchesQuery(ev, feedKey.slice(7))) return false;
      if (state.searchMedia && !hasImage(ev)) return false;
    }
    return true;
  }

  /* every whitespace-separated token must appear in the content or a hashtag
     tag (case-insensitive substring; CJK needs no tokenization for this) */
  function matchesQuery(ev, q) {
    var needles = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!needles.length) return true;
    var content = (ev.content || '').toLowerCase();
    var tagHay = '';
    (ev.tags || []).forEach(function (t) {
      if (t && t[0] === 't' && typeof t[1] === 'string') tagHay += ' #' + t[1].toLowerCase() + ' ';
    });
    for (var i = 0; i < needles.length; i++) {
      var n = needles[i].replace(/^#/, '');
      if (!n) continue;
      if (content.indexOf(n) < 0 && tagHay.indexOf(n) < 0) return false;
    }
    return true;
  }

  function ensureFeed(feedKey, route, seq) {
    var f = state.feeds.get(feedKey);
    if (f) { refreshLive(feedKey, f, seq); return f; }
    f = { key: feedKey, events: new Map(), order: [], loaded: false, liveSub: null, loadingOlder: false, exhausted: false, emptyLoads: 0, headTs: 0, buf: [], appendBuf: [], _finishT: null, offlineTimer: null, autoShorts: 0 };
    state.feeds.set(feedKey, f);

    var isThread = route.view === 'thread';
    var filters = initialFilters(route);

    f.offlineTimer = setTimeout(function () {
      if (!f.loaded && f.events.size === 0 && seq === state.viewSeq && isFeedActive(feedKey)) {
        setStatus('offline');
      }
    }, 9000);

    if (isThread) {
      startThread(route, f, seq);
      return f;
    }
    if (route.view === 'reactions') {
      startReactions(f, seq);
      return f;
    }
    if (route.view === 'notifications') {
      startNotificationsView(f, seq);
      return f;
    }
    if (route.view === 'dm') {
      startDmView(f, seq);
      return f;
    }
    if (route.view === 'dmthread') {
      startDmThreadView(f, seq, route.pk);
      return f;
    }
    if (route.view === 'group') {
      startGroupView(f, seq, route.id);
      return f;
    }
    if (route.view === 'circle') {
      startCircleView(f, seq);
      return f;
    }
    if (route.view === 'archive') {
      startArchiveView(f, seq, route.pubkey, route.date);
      return f;
    }

    f.liveSub = pool.sub(filters, {
      relays: relaysFor(feedKey),
      onevent: function (ev) {
        if (seq !== state.viewSeq && !isFeedActive(feedKey)) { /* still cache data */ }
        if (!passGate(feedKey, ev) || f.events.has(ev.id)) return;
        state.cache.set(ev.id, ev);
        if (f.loaded) {
          addLiveEvent(feedKey, ev);
        } else {
          f.buf.push(ev);
          if (f.buf.length > 800) f.buf.shift();
        }
      },
      oneose: function () {
        if (f.loaded) return;
        f.loaded = true;
        clearTimeout(f.offlineTimer);
        flushInitial(feedKey);
      }
    });
    return f;
  }

  function initialFilters(route) {
    switch (route.view) {
      case 'home': return [{ kinds: [1], limit: INITIAL_LIMIT.home }];
      case 'explore': return [{ kinds: [1], limit: INITIAL_LIMIT.explore }];
      case 'tag': return [{ kinds: [1], '#t': [route.tag], limit: INITIAL_LIMIT.tag }];
      case 'profile': return [{ kinds: [1], authors: [route.pubkey], limit: INITIAL_LIMIT.profile }];
      case 'search': return [{ kinds: [1], search: route.q, limit: INITIAL_LIMIT.search }];
    }
    return [{ kinds: [1], limit: 50 }];
  }

  function refreshLive(feedKey, f, seq) {
    if (state.paused) return;
    if (feedKey.indexOf('thread:') === 0 || feedKey.indexOf('search:') === 0) return;
    if (f.liveSub) { pool.unsub(f.liveSub); f.liveSub = null; }
    if (!f.order.length) return;
    var route = { view: feedKey === 'home' ? 'home' : feedKey === 'explore' ? 'explore' : 'tag', tag: feedKey.slice(4) };
    var filters = initialFilters(route);
    delete filters[0].limit;
    filters[0].since = Math.max(f.headTs - 60, Math.floor(Date.now() / 1000) - 86400);
    f.liveSub = pool.sub(filters, {
      relays: relaysFor(feedKey),
      onevent: function (ev) {
        if (!passGate(feedKey, ev) || f.events.has(ev.id)) return;
        state.cache.set(ev.id, ev);
        addLiveEvent(feedKey, ev);
      }
    });
  }

  function insertSorted(f, ev) {
    f.events.set(ev.id, ev);
    var i = f.order.length;
    while (i > 0 && f.events.get(f.order[i - 1]).created_at < ev.created_at) i--;
    f.order.splice(i, 0, ev.id);
    if (i === 0 || ev.created_at > f.headTs) f.headTs = Math.max(f.headTs, ev.created_at);
    if (f.order.length > MAX_FEED_EVENTS) {
      var removed = f.order.splice(MAX_FEED_EVENTS);
      removed.forEach(function (id) { f.events.delete(id); });
    }
    return i;
  }

  function flushInitial(feedKey) {
    var f = state.feeds.get(feedKey);
    if (!f) return;
    f.buf.sort(function (a, b) { return b.created_at - a.created_at; });
    var unique = [];
    var seen = new Set();
    f.buf.forEach(function (ev) { if (!seen.has(ev.id)) { seen.add(ev.id); unique.push(ev); } });
    unique.forEach(function (ev) { insertSorted(f, ev); trendRecord(ev); });
    f.buf = [];
    if (isFeedActive(feedKey)) {
      renderFeed(feedKey);
      setStatus(liveStatus());
    }
    if (state.paused && f.liveSub) { pool.unsub(f.liveSub); f.liveSub = null; }
    /* home: if Japanese posts are scarce, reach further back */
    if (feedKey === 'home' && f.events.size < 12 && f.autoShorts < 3) {
      f.autoShorts++;
      setTimeout(function () { if (!f.exhausted) loadOlder(feedKey); }, 400);
    }
  }

  function addLiveEvent(feedKey, ev) {
    if (state.paused) return;
    var f = state.feeds.get(feedKey);
    if (!f) return;
    trendRecord(ev);
    var isNewest = ev.created_at >= f.headTs;
    insertSorted(f, ev);
    if (!isFeedActive(feedKey) || !isNewest) return; /* out-of-order events render on next full pass */
    /* auto-update: insert immediately; native scroll anchoring keeps the reading position */
    var li = renderPost(ev, { animate: true, grid: useGrid() });
    if (useGrid()) {
      var col = shortestColumn();
      col.insertBefore(li, col.firstChild);
    } else {
      var feedEl = $('feed');
      feedEl.insertBefore(li, feedEl.firstChild);
    }
    trimFeedDom();
    ensureCounts([ev.id]);
    collectProfileNeeds([ev]);
  }

  function shortestColumn() {
    var best = null;
    document.querySelectorAll('#feed .m-col').forEach(function (c) {
      if (!best || c.offsetHeight < best.offsetHeight) best = c;
    });
    return best || $('feed');
  }

  function updatePill(n) {
    var pill = $('new-posts');
    if (n > 0) {
      pill.hidden = false;
      $('new-posts-label').textContent = I18N.t('feed.newPosts', { n: n > 99 ? '99+' : n });
    } else {
      pill.hidden = true;
    }
  }

  function trimFeedDom() {
    var feedEl = $('feed');
    if (feedEl.classList.contains('grid-mode')) {
      var perCol = Math.ceil(MAX_RENDER / 3) + 10;
      feedEl.querySelectorAll('.m-col').forEach(function (col) {
        while (col.children.length > perCol) col.removeChild(col.lastChild);
      });
      return;
    }
    while (feedEl.children.length > MAX_RENDER) feedEl.removeChild(feedEl.lastChild);
  }

  function isFeedActive(feedKey) {
    return feedKeyFor(state.route) === feedKey;
  }

  /* ---- older pages ---- */
  function canLoadOlder(feedKey) {
    return ['home', 'explore'].indexOf(feedKey) >= 0 || feedKey.indexOf('tag:') === 0 ||
      feedKey.indexOf('profile:') === 0 || feedKey.indexOf('search:') === 0;
  }

  function loadOlder(feedKey) {
    var f = state.feeds.get(feedKey);
    if (!f || !f.loaded || f.loadingOlder || f.exhausted || !canLoadOlder(feedKey)) return;
    var oldest = f.order.length ? f.events.get(f.order[f.order.length - 1]).created_at : Math.floor(Date.now() / 1000);
    f.loadingOlder = true;
    setSentinel('loading');
    var got = 0;
    var route = { view: feedKey.split(':')[0] === 'tag' ? 'tag' : feedKey.split(':')[0], tag: feedKey.slice(4), q: feedKey.slice(7), pubkey: feedKey.slice(8) };
    var filters = initialFilters(route);
    filters[0].until = oldest - 1;
    var subId = pool.sub(filters, {
      relays: relaysFor(feedKey),
      onevent: function (ev) {
        if (!passGate(feedKey, ev) || f.events.has(ev.id)) return;
        got++;
        f.appendBuf.push(ev);
      },
      oneose: function () { if (!f._finishT) f._finishT = setTimeout(finish, 2500); },
      timeoutMs: 9000
    });
    setTimeout(finish, 9500);
    function finish() {
      clearTimeout(f._finishT); f._finishT = null;
      pool.unsub(subId);
      f.loadingOlder = false;
      f.appendBuf.sort(function (a, b) { return b.created_at - a.created_at; });
      var added = 0;
      f.appendBuf.forEach(function (ev) {
        if (f.events.has(ev.id)) return;
        insertSorted(f, ev);
        trendRecord(ev);
        added++;
      });
      f.appendBuf = [];
      if (isFeedActive(feedKey) && added) {
        var newIds = f.order.slice(0, MAX_RENDER);
        var feedEl = $('feed');
        if (useGrid()) {
          /* append only the missing cards to existing columns — a full rebuild would clamp scroll */
          var missing = [];
          newIds.forEach(function (id) {
            if (!feedEl.querySelector('[data-id="' + id + '"]')) missing.push(id);
          });
          missing.forEach(function (id) {
            var ev2 = f.events.get(id);
            if (ev2) shortestColumn().appendChild(renderPost(ev2, { grid: true }));
          });
          ensureCounts(missing);
        } else {
          var frag = document.createDocumentFragment();
          var visible = Array.from(feedEl.children).map(function (n) { return n.dataset.id; });
          newIds = newIds.filter(function (id) { return visible.indexOf(id) < 0; });
          newIds.forEach(function (id) {
            if (feedEl.querySelector('[data-id="' + id + '"]') == null) {
              frag.appendChild(renderPost(f.events.get(id)));
            }
          });
          feedEl.appendChild(frag);
          ensureCounts(newIds);
        }
      }
      if (got === 0) {
        f.emptyLoads++;
        if (f.emptyLoads >= 2) { f.exhausted = true; setSentinel('done'); }
        else setSentinel('idle');
      } else {
        f.emptyLoads = 0;
        setSentinel('idle');
      }
      if (feedKey === 'home' && f.events.size < 12 && f.autoShorts < 3) {
        f.autoShorts++;
        setTimeout(function () { loadOlder(feedKey); }, 300);
      }
    }
  }

  /* ================= full feed rendering ================= */

  function renderFeed(feedKey) {
    var f = state.feeds.get(feedKey);
    var feedEl = $('feed');
    var profileCard = feedEl.querySelector('.profile-head'); /* keep profile header across re-renders */
    feedEl.innerHTML = '';
    var grid = useGrid() && f && f.loaded;
    feedEl.classList.toggle('grid-mode', !!grid);
    if (!f || !f.loaded) {
      for (var i = 0; i < 6; i++) feedEl.appendChild(skeleton());
      setStatus('connecting');
      return;
    }
    var shown = 0;
    var countIds = [];
    var profileNeeds = [];
    var colEls = grid ? buildColumns() : null;
    var idx = 0;
    f.order.slice(0, MAX_RENDER).forEach(function (id) {
      var ev = f.events.get(id);
      if (state.muted.has(ev.pubkey)) return;
      if (feedKey.indexOf('search:') === 0 && state.searchMedia && !hasImage(ev)) return;
      var card = renderPost(ev, grid ? { grid: true } : undefined);
      (grid ? colEls[idx % colEls.length] : feedEl).appendChild(card);
      idx++;
      countIds.push(id);
      profileNeeds.push(ev.pubkey);
      shown++;
    });
    if (!shown) {
      feedEl.classList.remove('grid-mode');
      feedEl.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-explore'),
        el('p', { text: feedKey.indexOf('search:') === 0 && state.searchMedia ? I18N.t('feed.emptySearchMedia') : emptyMessage(feedKey) })
      ]));
    }
    if (profileCard) feedEl.insertBefore(profileCard, feedEl.firstChild);
    setSentinel(f.exhausted ? 'done' : 'idle');
    ensureCounts(countIds);
    fetchProfiles(profileNeeds);
  }

  /* ---- masonry (grid) mode: JS column distribution ---- */
  function useGrid() {
    return state.viewMode === 'grid' && isLiveRoute(state.route);
  }
  function buildColumns() {
    var feedEl = $('feed');
    var w = feedEl.clientWidth || window.innerWidth;
    var cols = Math.max(1, Math.min(3, Math.floor(w / 340)));
    var colEls = [];
    for (var c = 0; c < cols; c++) {
      var col = el('div', { class: 'm-col' });
      feedEl.appendChild(col);
      colEls.push(col);
    }
    return colEls;
  }

  function emptyMessage(feedKey) {
    if (feedKey.indexOf('search:') === 0) return I18N.t('feed.emptySearch');
    if (feedKey.indexOf('tag:') === 0) return I18N.t('feed.emptyTag');
    if (feedKey.indexOf('profile:') === 0) return I18N.t('feed.emptyProfile');
    return I18N.t('feed.empty');
  }

  function skeleton() {
    return el('div', { class: 'skel' }, [
      el('div', { class: 'bar', style: 'width:44px;height:44px;border-radius:50%;flex:none' }),
      el('div', { style: 'flex:1;display:flex;flex-direction:column;gap:8px' }, [
        el('div', { class: 'bar', style: 'height:12px;width:35%' }),
        el('div', { class: 'bar', style: 'height:10px;width:92%' }),
        el('div', { class: 'bar', style: 'height:10px;width:70%' }),
        el('div', { class: 'bar', style: 'height:10px;width:45%' })
      ])
    ]);
  }

  function collectProfileNeeds(evs) {
    fetchProfiles(evs.map(function (e) { return e.pubkey; }));
  }

  function setStatus(mode) {
    var bar = $('feed-status');
    bar.classList.remove('live');
    bar.innerHTML = '';
    if (mode === 'connecting') {
      bar.appendChild(el('span', { class: 'spinner' }));
      bar.appendChild(el('span', { text: I18N.t('feed.connecting') }));
    } else if (mode === 'live' || mode === 'paused') {
      var dot = el('span', { class: 'dot' + (mode === 'paused' ? ' off' : '') });
      bar.appendChild(dot);
      bar.appendChild(el('span', { text: mode === 'paused' ? I18N.t('feed.paused') : I18N.t('feed.live') }));
      if (mode === 'live') bar.classList.add('live');
      if (isLiveRoute(state.route)) bar.appendChild(pauseBtn());
    } else if (mode === 'offline') {
      bar.appendChild(svgIcon('i-mute'));
      bar.appendChild(el('span', { text: I18N.t('feed.offline') }));
    }
  }

  function isLiveRoute(route) {
    return ['home', 'explore', 'tag'].indexOf(route.view) >= 0;
  }
  function liveStatus() {
    return state.paused && isLiveRoute(state.route) ? 'paused' : 'live';
  }

  function pauseBtn() {
    var paused = !!state.paused;
    var b = el('button', {
      class: 'pause-btn', type: 'button',
      title: paused ? I18N.t('feed.resume') : I18N.t('feed.pause')
    }, [
      svgIcon(paused ? 'i-play' : 'i-pause'),
      el('span', { text: paused ? I18N.t('feed.resume') : I18N.t('feed.pause') })
    ]);
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      togglePause();
    });
    return b;
  }

  function togglePause() {
    state.paused = !state.paused;
    lsSet('paused', state.paused);
    var fk = feedKeyFor(state.route);
    var f = state.feeds.get(fk);
    if (state.paused) {
      if (f && f.liveSub) { pool.unsub(f.liveSub); f.liveSub = null; }
      if (f && f.loaded && isFeedActive(fk)) renderFeed(fk);
      setStatus(liveStatus());
    } else {
      if (f && f.loaded && isLiveRoute(state.route)) refreshLive(fk, f, state.viewSeq);
      setStatus(liveStatus());
    }
  }

  function setSentinel(mode) {
    var s = $('sentinel');
    if (mode === 'done') { s.classList.add('done'); s.innerHTML = ''; }
    else {
      s.classList.remove('done');
      s.innerHTML = '';
      if (mode === 'loading') s.appendChild(el('span', { text: I18N.t('feed.loadingMore') }));
    }
  }

  /* ================= thread view ================= */

  function startThread(route, f, seq) {
    setStatus('connecting');
    var rootId = route.id;
    var root = null;
    var replies = new Map();
    var ancestors = []; /* parent chain above the clicked post, oldest first */

    pool.sub([{ ids: [rootId] }], {
      relays: ALL_RELAYS, timeoutMs: 8000,
      onevent: function (ev) {
        if (!root || ev.created_at > root.created_at) {
          root = ev;
          state.cache.set(ev.id, ev);
          fetchProfiles([ev.pubkey]);
          renderThread(root, replies, seq, ancestors);
          fetchParentChain(ev, 0);
        }
      }
    });

    /* Walk up the e-tag chain (max 3) so replies opened in the feed show their context. */
    function fetchParentChain(ev, depth) {
      if (depth >= 3) return;
      var marked = (ev.tags || []).filter(function (t) { return t[0] === 'e' && t[3] === 'reply'; });
      var eTags = (ev.tags || []).filter(function (t) { return t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] || ''); });
      var parentId = marked.length ? marked[marked.length - 1][1] : (eTags.length ? eTags[eTags.length - 1][1] : null);
      if (!parentId || parentId === ev.id) return;
      var got = false;
      pool.sub([{ ids: [parentId] }], {
        relays: ALL_RELAYS, timeoutMs: 6000,
        onevent: function (pev) {
          if (got) return;
          got = true;
          ancestors.unshift(pev);
          state.cache.set(pev.id, pev);
          fetchProfiles([pev.pubkey]);
          ensureCounts([pev.id]);
          renderThread(root, replies, seq, ancestors);
          fetchParentChain(pev, depth + 1);
        }
      });
    }

    var sub2 = pool.sub([{ kinds: [1], '#e': [rootId], limit: 300 }], {
      relays: ALL_RELAYS, timeoutMs: 9000,
      onevent: function (ev) {
        if (!replies.has(ev.id) && ev.id !== rootId) {
          replies.set(ev.id, ev);
          state.cache.set(ev.id, ev);
        }
      },
      oneose: function () { if (!f._finishT) f._finishT = setTimeout(lvl2, 2000); }
    });
    setTimeout(lvl2, 9500);

    function lvl2() {
      clearTimeout(f._finishT); f._finishT = null;
      pool.unsub(sub2);
      var ids = Array.from(replies.keys()).slice(0, 60);
      if (!ids.length) return done();
      var chunks = [];
      for (var i = 0; i < ids.length; i += 20) chunks.push(ids.slice(i, i + 20));
      var pendingChunks = chunks.length;
      chunks.forEach(function (chunk) {
        pool.sub([{ kinds: [1], '#e': chunk, limit: 300 }], {
          relays: ALL_RELAYS, timeoutMs: 6000,
          onevent: function (ev) {
            if (!replies.has(ev.id) && ev.id !== rootId) {
              replies.set(ev.id, ev);
              state.cache.set(ev.id, ev);
            }
          },
          oneose: function () { if (--pendingChunks <= 0) done(); }
        });
      });
      setTimeout(done, 6500);
    }

    function done() {
      if (seq !== state.viewSeq || !isFeedActive('thread:' + rootId)) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      renderThread(root, replies, seq, ancestors);
      setStatus('live');
      var ids = [rootId].concat(Array.from(replies.keys()));
      ensureCounts(ids.slice(0, 40));
      fetchProfiles(ids.map(function (id) {
        var e = id === rootId ? root : replies.get(id);
        return e ? e.pubkey : null;
      }).filter(Boolean));
    }
    setTimeout(done, 10500);
  }

  function renderThread(root, replies, seq, ancestors) {
    if (seq !== state.viewSeq) return;
    var feedEl = $('feed');
    feedEl.innerHTML = '';
    if (!root) {
      feedEl.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-mute'),
        el('p', { text: I18N.t('quoted.unavailable') })
      ]));
      return;
    }
    (ancestors || []).forEach(function (ev) {
      if (!state.muted.has(ev.pubkey) && ev.id !== root.id) feedEl.appendChild(renderPost(ev));
    });
    var rootPost = renderPost(root);
    rootPost.classList.add('focus');
    feedEl.appendChild(rootPost);
    feedEl.appendChild(buildReplyBox(root));
    var list = Array.from(replies.values())
      .filter(function (ev) { return !state.muted.has(ev.pubkey); })
      .sort(function (a, b) { return a.created_at - b.created_at; })
      .slice(0, 150);
    list.forEach(function (ev) {
      var parentIds = targetsOfEvent(ev);
      var isDirect = parentIds.indexOf(root.id) >= 0;
      feedEl.appendChild(renderPost(ev, { indent: !isDirect }));
    });
  }

  /* ================= thread reply composer (NIP-10 tags) ================= */

  /* draft text per root id, so live re-renders of the thread don't wipe typing */
  var replyDrafts = {};

  /* direct reply: tag the target post itself as the thread root (NIP-10 root
     marker) and p-mention its author for the notification. Deliberately does
     NOT inherit the target's parent thread, so the reply always lands as a
     direct child of the post the user replied to. */
  function replyTagsFor(parent) {
    return [['e', parent.id, '', 'root'], ['p', parent.pubkey]];
  }

  function buildReplyBox(root) {
    var ta = el('textarea', {
      rows: 2, maxlength: 8000,
      placeholder: I18N.t('compose.replyPlaceholder')
    });
    ta.value = replyDrafts[root.id] || '';
    var status = el('span', { class: 'composer-status' });
    var btn = el('button', { class: 'btn primary', text: I18N.t('compose.reply') });
    btn.addEventListener('click', function () { submitReply(root, ta, btn, status); });
    ta.addEventListener('input', function () {
      replyDrafts[root.id] = ta.value;
      replyAutoGrow(ta);
    });
    ta.addEventListener('focus', function () { if (!state.me) join(); });
    attachMentionAutocomplete(ta);
    return el('div', { class: 'composer reply-box' }, [
      el('div', { class: 'composer-main' }, [
        ta,
        el('div', { class: 'composer-bar' }, [status, btn])
      ])
    ]);
  }

  function submitReply(root, ta, btn, status) {
    var signer = getSigner();
    if (!state.me || !signer) { join(); return; }
    var text = ta.value.trim();
    if (!text) return;
    btn.disabled = true;
    status.textContent = I18N.t('compose.posting');
    signer.signEvent({
      kind: 1, content: text,
      created_at: Math.floor(Date.now() / 1000),
      tags: dedupeTags(replyTagsFor(root).concat(mentionTagsFor(text))), pubkey: state.me
    }).then(function (signed) {
      pool.publish(signed);
      ta.value = '';
      mentionPicked = [];
      delete replyDrafts[root.id];
      replyAutoGrow(ta);
      toast(I18N.t('compose.posted'));
      /* show our own reply at the end of the thread right away */
      var feedEl = $('feed');
      if (feedEl) feedEl.appendChild(renderPost(signed));
    }).catch(function () {
      toast(I18N.t('compose.failed'));
    }).finally(function () {
      btn.disabled = false;
      status.textContent = '';
    });
  }

  function replyAutoGrow(t) {
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 240) + 'px';
  }

  /* ================= @mention autocomplete ================= */

  /* picked mentions waiting to be sent; pruned on submit against the text */
  var mentionPicked = [];

  function mentionCandidates(q) {
    q = (q || '').toLowerCase();
    var arr = [];
    state.profiles.forEach(function (p, pk) {
      if (!p) return;
      var dn = String(p.display_name || '').trim();
      var nm = String(p.name || '').trim();
      var npub = Nostr.npubFromPubkey(pk) || '';
      if (!dn && !nm && !p.nip05) return;
      var fields = [dn, nm, p.nip05 || '', npub].map(function (s) { return String(s).toLowerCase(); });
      var score = -1;
      for (var i = 0; i < fields.length; i++) {
        if (!fields[i]) continue;
        if (!q) { score = 2; break; }
        if (fields[i].indexOf(q) === 0) { score = 0; break; }
        if (fields[i].indexOf(q) > 0) { score = 1; break; }
      }
      if (score < 0) return;
      arr.push({
        score: score, pk: pk, npub: npub,
        name: dn || nm || npub.slice(0, 12) + '…',
        sub: p.nip05 || npub.slice(0, 20) + '…'
      });
    });
    arr.sort(function (a, b) { return a.score - b.score || a.name.length - b.name.length; });
    return arr.slice(0, 6);
  }

  /* p tags for picked mentions still present as "@npub…" in the content */
  function mentionTagsFor(content) {
    var out = [], seen = {};
    mentionPicked = mentionPicked.filter(function (m) { return content.indexOf('@' + m.npub) >= 0; });
    mentionPicked.forEach(function (m) {
      if (!seen[m.pk]) { seen[m.pk] = 1; out.push(['p', m.pk]); }
    });
    return out;
  }

  function dedupeTags(tags) {
    var seen = {}, out = [];
    tags.forEach(function (t) {
      var k = t[0] + ':' + t[1];
      if (seen[k]) return;
      seen[k] = 1;
      out.push(t);
    });
    return out;
  }

  function attachMentionAutocomplete(ta) {
    var panel = null, items = [], sel = 0;

    function close() {
      if (panel) { panel.remove(); panel = null; }
      items = [];
    }

    function currentQuery() {
      var before = ta.value.slice(0, ta.selectionStart);
      var m = before.match(/(^|\s)@([^\s]*)$/);
      return m ? m[2] : null;
    }

    function render() {
      panel.innerHTML = '';
      items.forEach(function (it, i) {
        var li = el('li', { class: 'mention-item' + (i === sel ? ' sel' : '') }, [
          el('span', { class: 'mention-name', text: it.name }),
          el('span', { class: 'mention-sub', text: it.sub })
        ]);
        li.addEventListener('mousedown', function (e) { e.preventDefault(); pick(it); });
        panel.appendChild(li);
      });
    }

    function open(q) {
      items = mentionCandidates(q);
      if (!items.length) { close(); return; }
      sel = 0;
      if (!panel) {
        panel = el('ul', { class: 'mention-panel' });
        ta.insertAdjacentElement('afterend', panel);
      }
      render();
    }

    function pick(it) {
      var pos = ta.selectionStart;
      var before = ta.value.slice(0, pos);
      var m = before.match(/(^|\s)@([^\s]*)$/);
      if (m) {
        var keep = m[1]; /* leading whitespace, kept as-is */
        var insert = '@' + it.npub + ' ';
        ta.value = before.slice(0, before.length - m[0].length) + keep + insert + ta.value.slice(pos);
        var caret = before.length - m[0].length + keep.length + insert.length;
        ta.setSelectionRange(caret, caret);
        mentionPicked.push({ pk: it.pk, npub: it.npub });
      }
      close();
      ta.focus();
      if (ta.id === 'composer-text') autoGrow(); else replyAutoGrow(ta);
    }

    ta.addEventListener('input', function () {
      var q = currentQuery();
      if (q === null) close();
      else open(q);
    });
    ta.addEventListener('keydown', function (e) {
      if (!panel || !items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); render(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
      else if (e.key === 'Enter') { e.preventDefault(); pick(items[sel]); }
      else if (e.key === 'Escape') { close(); }
    });
    ta.addEventListener('blur', function () { setTimeout(close, 120); });
  }

  /* ================= NIP-07 join & reactions ================= */

  /* Returns a NIP-07-like signer: extension first, then the site-local nsec key. */
  function getSigner() {
    if (window.nostr && typeof window.nostr.signEvent === 'function' && typeof window.nostr.getPublicKey === 'function') {
      return window.nostr;
    }
    if (state.nsec) {
      var priv = NostrSigner.privFromNsec(state.nsec);
      if (priv) {
        return {
          getPublicKey: function () { return Promise.resolve(NostrSigner.pubkeyFromPriv(priv)); },
          signEvent: function (ev) { return NostrSigner.signWith(priv, ev); }
        };
      }
    }
    return null;
  }

  function onHeartClick(ev) {
    if (!state.me || !getSigner()) { join(); return; }
    toggleReaction(ev);
  }

  function toggleReaction(ev) {
    if (!state.me || !getSigner()) { join(); return; }
    sendReaction(ev, state.myReactions[ev.id] === '+' ? '-' : '+', getSigner());
  }

  function sendReaction(ev, content, signer) {
    var unsigned = {
      kind: 7,
      content: content, /* '+' like, '-' undo (NIP-25) */
      created_at: Math.floor(Date.now() / 1000),
      tags: [['e', ev.id, '', 'reply'], ['p', ev.pubkey]],
      pubkey: state.me
    };
    signer.signEvent(unsigned).then(function (signed) {
      pool.publish(signed);
      state.myReactions[ev.id] = content;
      state.myReactionsTs[ev.id] = signed.created_at;
      lsSet('myReactions', state.myReactions);
      lsSet('myReactionsTs', state.myReactionsTs);
      var c = state.counts.get(ev.id);
      if (c) {
        if (content === '+') {
          if (!c.reactors[state.me]) { c.reactors[state.me] = 1; c.reactions++; } /* mark so the relay echo doesn't double-count */
        } else {
          delete c.reactors[state.me]; /* so a later re-like counts again */
          c.reactions = Math.max(0, c.reactions - 1);
        }
        updateCountDom(ev.id);
      }
      updateHeartDom(ev.id);
      toast(content === '+' ? I18N.t('react.done') : I18N.t('react.removed'));
    }).catch(function () {
      toast(I18N.t('join.denied'));
    });
  }

  function updateHeartDom(id) {
    document.querySelectorAll('.post[data-id="' + id + '"] .count-btn.react, .circle-card[data-id="' + id + '"] .count-btn.react').forEach(function (b) {
      b.classList.toggle('on', state.myReactions[id] === '+');
    });
  }

  /* ================= reposts (kind 6) & quote posts (NIP-18) ================= */

  /* repost button: choose between a plain repost and a quote post */
  function onRepostClick(ev, anchor) {
    if (!state.me || !getSigner()) { join(); return; }
    openLayerMenu(anchor, [
      { icon: 'i-repost', label: I18N.t('repost.do'), fn: function () { sendRepost(ev); } },
      { icon: 'i-compose', label: I18N.t('repost.quote'), fn: function () { openQuoteComposer(ev); } }
    ]);
  }

  function sendRepost(ev) {
    var signer = getSigner();
    if (!state.me || !signer) { join(); return; }
    signer.signEvent({
      kind: 6,
      content: '',
      created_at: Math.floor(Date.now() / 1000),
      tags: [['e', ev.id], ['p', ev.pubkey]],
      pubkey: state.me
    }).then(function (signed) {
      pool.publish(signed);
      state.myReposts[ev.id] = 1;
      lsSet('myReposts', state.myReposts);
      var c = state.counts.get(ev.id);
      if (c && !c.reposters[state.me]) {
        c.reposters[state.me] = 1;
        c.reposts++;
        updateCountDom(ev.id);
      }
      updateRepostDom(ev.id);
      toast(I18N.t('repost.done'));
    }).catch(function () {
      toast(I18N.t('join.denied'));
    });
  }

  function updateRepostDom(id) {
    document.querySelectorAll('.post[data-id="' + id + '"] .count-btn.repost').forEach(function (b) {
      b.classList.toggle('on', !!state.myReposts[id]);
    });
  }

  /* quote post: kind 1 carrying a q tag (rendered by buildQuoteBox) */
  function openQuoteComposer(ev) {
    var layer = el('div', { class: 'modal-layer' });
    var ta = el('textarea', {
      class: 'modal-input', rows: 4, maxlength: 8000,
      placeholder: I18N.t('repost.quotePlaceholder')
    });
    var status = el('span', { class: 'composer-status' });
    var post = el('button', { class: 'btn primary', text: I18N.t('compose.post') });
    var cancel = el('button', { class: 'modal-close', text: I18N.t('join.cancel') });
    var quote = el('div', { class: 'quote-box', style: 'cursor:default;max-height:170px;overflow:hidden' });
    renderQuoteInner(quote, ev);
    var modal = el('div', { class: 'modal' }, [
      el('h3', { class: 'modal-title', text: I18N.t('repost.quoteTitle') }),
      ta,
      quote,
      el('div', { class: 'join-nsec-row', style: 'justify-content:flex-end;align-items:center' }, [status, post]),
      cancel
    ]);
    layer.appendChild(modal);
    document.body.appendChild(layer);
    ta.focus();

    function close() {
      layer.remove();
      document.removeEventListener('keydown', escClose);
    }
    function escClose(e) { if (e.key === 'Escape') close(); }
    attachMentionAutocomplete(ta);
    post.addEventListener('click', function () { submitQuote(ev, ta, post, status, close); });
    cancel.addEventListener('click', close);
    layer.addEventListener('click', function (e) { if (e.target === layer) close(); });
    document.addEventListener('keydown', escClose);
  }

  function submitQuote(ev, ta, btn, status, close) {
    var signer = getSigner();
    if (!state.me || !signer) { join(); close(); return; }
    var text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    btn.disabled = true;
    status.textContent = I18N.t('compose.posting');
    signer.signEvent({
      kind: 1, content: text,
      created_at: Math.floor(Date.now() / 1000),
      tags: dedupeTags([['q', ev.id, '', ev.pubkey], ['p', ev.pubkey]].concat(mentionTagsFor(text))),
      pubkey: state.me
    }).then(function (signed) {
      pool.publish(signed);
      close();
      toast(I18N.t('compose.posted'));
      if (state.route.view === 'home' || state.route.view === 'explore') insertOwnPost(signed);
    }).catch(function () {
      toast(I18N.t('compose.failed'));
    }).finally(function () {
      btn.disabled = false;
      status.textContent = '';
    });
  }

  /* ================= zaps (NIP-57 send) ================= */

  var ZAP_PRESETS = [21, 100, 500, 1000, 5000, 10000];
  var lnurlCache = new Map(); /* lud16/lud06 -> Promise of LNURL pay-request JSON */

  /* lud16 (user@domain) or lud06 (lnurl1…) -> LNURL pay-request URL (LUD-01/06). */
  function lnurlPayUrl(addr) {
    var a = String(addr || '').trim().replace(/^lightning:/i, '').split('?')[0];
    if (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(a)) {
      var parts = a.toLowerCase().split('@');
      return 'https://' + parts[1] + '/.well-known/lnurlp/' + encodeURIComponent(parts[0]);
    }
    return Nostr.lnurlDecode(a);
  }

  function lnurlFetchJson(url) {
    url = url.replace(/^http:\/\//i, 'https://'); /* http would be mixed-content blocked on https anyway */
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 15000) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal, headers: { Accept: 'application/json' } } : { headers: { Accept: 'application/json' } })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json().catch(function () { throw new Error('invalid JSON'); });
      })
      .catch(function (err) {
        if (err && err.name === 'AbortError') throw new Error('timeout');
        if (err instanceof TypeError) throw new Error('network/CORS blocked');
        throw err;
      })
      .finally(function () { if (timer) clearTimeout(timer); });
  }

  function fetchLnurlPay(addr) {
    if (lnurlCache.has(addr)) return lnurlCache.get(addr);
    var url = lnurlPayUrl(addr);
    var p = url ? lnurlFetchJson(url).then(function (j) {
      if (!j || j.status === 'ERROR') throw new Error((j && j.reason) || 'LNURL error');
      if (j.tag !== 'payRequest' || !j.callback) throw new Error('not a pay request');
      return j;
    }) : Promise.reject(new Error('bad lightning address'));
    p.catch(function () { lnurlCache.delete(addr); });
    lnurlCache.set(addr, p);
    return p;
  }

  /* Encryption of the zap message (9734 content, NIP-57). Preference order:
     extension nip04 (widest LNURL-server support) → extension nip44 (NIP-57's
     current scheme; extensions that dropped the deprecated nip04 still have it)
     → local-key NIP-04 via WebCrypto. Without this fallback, users of nip04-less
     extensions would silently lose the zap message. */
  function zapMessageEncrypt(toPk, text) {
    if (window.nostr && window.nostr.nip04 && typeof window.nostr.nip04.encrypt === 'function') {
      return window.nostr.nip04.encrypt(toPk, text);
    }
    var w = walletNip44();
    if (w) return w.encrypt(toPk, text);
    var priv = state.nsec ? NostrSigner.privFromNsec(state.nsec) : null;
    if (!priv) return Promise.reject(new Error('no local key'));
    var shared = NostrSigner.ecdh(priv, toPk);
    if (!shared) return Promise.reject(new Error('ecdh failed'));
    return crypto.subtle.digest('SHA-256', shared)
      .then(function (keyRaw) {
        return crypto.subtle.importKey('raw', keyRaw, { name: 'AES-CBC' }, false, ['encrypt']);
      })
      .then(function (key) {
        var iv = crypto.getRandomValues(new Uint8Array(16));
        return crypto.subtle.encrypt({ name: 'AES-CBC', iv: iv }, key, new TextEncoder().encode(text))
          .then(function (cipher) { return b64eU8(new Uint8Array(cipher)) + '?iv=' + b64eU8(iv); });
      });
  }

  function zapTagsFor(target, msats, addr) {
    var tags = [['p', target.ev ? target.ev.pubkey : target.pk]];
    if (target.ev) tags.push(['e', target.ev.id]);
    tags.push(['relays'].concat(HOME_RELAYS)); /* NIP-57: ["relays","wss://a",…] — flat, where the wallet publishes the 9735 receipt */
    tags.push(['amount', String(msats)]);
    tags.push(['lnurl', addr]);
    return tags;
  }

  /* LUD-06/LUD-12: max comment bytes the LNURL server accepts (some servers use the old `comment` name). */
  function zapCommentMax(pay) {
    var v = pay.commentAllowed != null ? pay.commentAllowed : pay.comment;
    return parseInt(v, 10) || 0;
  }

  /* Cut str so its UTF-8 encoding stays within maxBytes, without splitting a character. */
  function truncateUtf8(str, maxBytes) {
    var total = 0, out = '', i = 0;
    while (i < str.length) {
      var cp = str.codePointAt(i);
      var bytes = cp <= 0x7F ? 1 : cp <= 0x7FF ? 2 : cp <= 0xFFFF ? 3 : 4;
      if (total + bytes > maxBytes) break;
      total += bytes;
      out += String.fromCodePoint(cp);
      i += cp > 0xFFFF ? 2 : 1;
    }
    return out;
  }

  /* Ask the LNURL server for an invoice, attaching the signed kind 9734 zap request.
     opts.plain: skip the 9734 and send the message as a LUD-12 comment only — the
     server embeds it as the invoice description, so the payer's wallet shows the
     message as a readable memo (no zap receipt gets published). */
  function createZapInvoice(target, pay, addr, sats, msg, opts) {
    opts = opts || {};
    var msats = sats * 1000;
    var pk = target.ev ? target.ev.pubkey : target.pk;
    var canNostr = !!(pay.allowsNostr && pay.nostrPubkey) && !opts.plain;
    var contentP = (msg && canNostr)
      ? zapMessageEncrypt(pk, msg).catch(function () { return ''; }) /* unencrypted fallback */
      : Promise.resolve('');
    return contentP.then(function (content) {
      if (!canNostr) return null; /* plain LNURL payment — no zap receipt will be published */
      var signer = getSigner();
      if (!signer) { var err = new Error('not signed in'); err.denied = true; throw err; }
      return signer.signEvent({
        kind: 9734, content: content,
        created_at: Math.floor(Date.now() / 1000),
        tags: zapTagsFor(target, msats, addr),
        pubkey: state.me
      });
    }).then(function (signed) {
      var u = pay.callback + (pay.callback.indexOf('?') >= 0 ? '&' : '?') + 'amount=' + msats;
      if (signed) u += '&nostr=' + encodeURIComponent(JSON.stringify(signed));
      /* LUD-06/LUD-12 comment: the recipient's wallet displays it as the payment note.
         Without this, the message only reaches zap-receipt-aware Nostr clients. */
      var maxComment = zapCommentMax(pay);
      if (msg && maxComment > 0) u += '&comment=' + encodeURIComponent(truncateUtf8(msg, maxComment));
      return lnurlFetchJson(u);
    }).then(function (j) {
      if (!j || j.status === 'ERROR') throw new Error((j && j.reason) || 'LNURL error');
      if (!j.pr || typeof j.pr !== 'string') throw new Error('no invoice');
      return j.pr;
    });
  }

  /* Zap dialog: target = { ev } for a note zap, or { pk } for a profile zap. */
  function openZapDialog(target) {
    var pk = target.ev ? target.ev.pubkey : target.pk;
    var p = getProfile(pk);
    if (!p || !p.lud16) { toast(I18N.t('zap.noAddr')); return; }
    if (!state.me || !getSigner()) { join(); return; }

    var name = profileName(p) || shortNpub(pk);
    var layer = el('div', { class: 'modal-layer' });
    var modal = el('div', { class: 'modal zap-modal' });
    layer.appendChild(modal);
    document.body.appendChild(layer);
    modal.appendChild(el('h3', { class: 'modal-title' }, [svgIcon('i-zap', 'ic'), ' ' + I18N.t('zap.title')]));
    var loading = el('p', { class: 'modal-sub', text: I18N.t('zap.loading') });
    modal.appendChild(loading);

    function close() {
      layer.remove();
      document.removeEventListener('keydown', escClose);
    }
    function escClose(e) { if (e.key === 'Escape') close(); }
    layer.addEventListener('click', function (e) { if (e.target === layer) close(); });
    document.addEventListener('keydown', escClose);

    fetchLnurlPay(p.lud16).then(function (pay) {
      loading.remove();
      renderAmountForm(pay);
    }).catch(function (err) {
      console.error('[zap] LNURL load failed for ' + p.lud16 + ':', err);
      loading.remove();
      modal.appendChild(el('p', { class: 'warn', text: I18N.t('zap.loadFailed') + ' (' + ((err && err.message) || 'error') + ')' }));
      modal.appendChild(el('p', { class: 'modal-sub', style: 'word-break:break-all', text: p.lud16 }));
      modal.appendChild(el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close }));
    });

    function renderAmountForm(pay) {
      var minSats = Math.max(1, Math.ceil((pay.minSendable || 1000) / 1000));
      var maxSats = Math.max(minSats, Math.floor((pay.maxSendable || 21e9) / 1000));
      var fixed = minSats === maxSats;
      var presets = fixed ? [] : ZAP_PRESETS.filter(function (v) { return v >= minSats && v <= maxSats; });
      if (!fixed && !presets.length) presets = [minSats];
      var canNostr = !!(pay.allowsNostr && pay.nostrPubkey); /* encrypted 9734 → 9735 zap receipt */
      var canComment = zapCommentMax(pay) > 0; /* LUD-06/LUD-12 → recipient's wallet payment note */

      var amountInput = el('input', {
        class: 'modal-input zap-amount', type: 'number', inputmode: 'numeric',
        min: minSats, max: maxSats, step: 1, value: presets[0] || minSats
      });
      var msgInput = el('textarea', {
        class: 'modal-input', rows: 2, maxlength: 180,
        placeholder: I18N.t(canNostr ? 'zap.messagePh' : 'zap.messagePhPlain')
      });
      var msgField = (canNostr || canComment)
        ? msgInput
        : el('p', { class: 'zap-note', text: I18N.t('zap.msgNoPath') });
      /* zap memo shows the encrypted 9734 content in the payer's wallet; when the
         server also takes comments, offer a plain-payment mode with a readable memo */
      var plainMemo = (canNostr && canComment)
        ? el('label', { class: 'zap-plain' }, [
            el('input', { type: 'checkbox' }),
            el('span', { text: I18N.t('zap.plainMemo') })
          ])
        : null;
      var status = el('span', { class: 'composer-status' });
      var submit = el('button', { class: 'btn primary', text: I18N.t('zap.create') });

      var chips = el('div', { class: 'zap-chips' });
      presets.forEach(function (v) {
        var chip = el('button', {
          class: 'zap-chip' + (String(v) === amountInput.value ? ' on' : ''), type: 'button',
          text: fmtSats(v)
        });
        chip.addEventListener('click', function () {
          amountInput.value = v;
          chips.querySelectorAll('.zap-chip').forEach(function (c) { c.classList.remove('on'); });
          chip.classList.add('on');
        });
        chips.appendChild(chip);
      });

      var nodes = [
        el('p', { class: 'modal-sub', text: target.ev ? I18N.t('zap.toNote', { name: name }) : I18N.t('zap.toProfile', { name: name }) }),
        chips,
        el('div', { class: 'zap-amount-row' }, [amountInput, el('span', { class: 'zap-sats', text: 'sats' })]),
        fixed ? el('p', { class: 'zap-note', text: I18N.t('zap.range', { min: fmtSats(minSats), max: fmtSats(maxSats) }) }) : null,
        !canNostr ? el('p', { class: 'warn', text: I18N.t('zap.notZapCapable') }) : null,
        msgField,
        msgField === msgInput ? plainMemo : null,
        el('div', { class: 'join-nsec-row', style: 'justify-content:flex-end;align-items:center' }, [status, submit]),
        el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close })
      ];
      nodes.forEach(function (n) { if (n) modal.appendChild(n); });
      amountInput.focus();

      submit.addEventListener('click', function () {
        var sats = parseInt(amountInput.value, 10);
        if (!sats || sats < minSats || sats > maxSats) {
          status.textContent = I18N.t('zap.range', { min: fmtSats(minSats), max: fmtSats(maxSats) });
          return;
        }
        submit.disabled = true;
        status.textContent = I18N.t('zap.creating');
        var msg = msgInput.value.trim();
        createZapInvoice(target, pay, p.lud16, sats, msg, {
          plain: !!(plainMemo && plainMemo.querySelector('input').checked && msg)
        }).then(function (pr) {
          toast(I18N.t('zap.created'));
          renderInvoice(sats, pr, msg);
        }).catch(function (err) {
          console.error('[zap] invoice creation failed:', err);
          toast(err && err.denied ? I18N.t('join.denied') : I18N.t('zap.failed') + ' (' + ((err && err.message) || 'error') + ')');
        }).finally(function () {
          submit.disabled = false;
          status.textContent = '';
        });
      });
    }

    function renderInvoice(sats, pr, msg) {
      modal.innerHTML = '';
      modal.appendChild(el('h3', { class: 'modal-title' }, [svgIcon('i-zap', 'ic'), ' ' + I18N.t('zap.invoiceTitle')]));
      modal.appendChild(el('p', { class: 'zap-amount-big', text: fmtSats(sats) + ' sats' }));

      var qrBox = el('div', { class: 'zap-qr-box', title: I18N.t('zap.copyInvoice') });
      var drew = drawQr(qrBox, pr);
      if (drew) qrBox.addEventListener('click', function () { copyText(pr); });
      modal.appendChild(qrBox);

      var inv = el('p', {
        class: 'zap-inv', title: I18N.t('zap.copyInvoice'),
        onclick: function () { copyText(pr); }
      }, [document.createTextNode(pr.slice(0, 24) + '…' + pr.slice(-12))]);
      modal.appendChild(inv);

      /* tell the payer what their wallet's memo will show (invoice description) */
      var d = bolt11Details(pr);
      if (d.desc && /\?iv=/.test(d.desc)) {
        modal.appendChild(el('p', { class: 'zap-note', text: I18N.t('zap.memoEncrypted') }));
      } else if (msg && d.desc && d.desc.indexOf(msg) >= 0) {
        modal.appendChild(el('p', { class: 'zap-note', text: I18N.t('zap.memoVisible') }));
      }

      var actions = el('div', { class: 'zap-actions' });
      if (window.webln && typeof window.webln.sendPayment === 'function') {
        actions.appendChild(el('button', {
          class: 'btn primary', text: I18N.t('zap.payWallet'),
          onclick: function () {
            Promise.resolve(window.webln.enable ? window.webln.enable() : null)
              .catch(function () { /* keep going — sendPayment may still prompt */ })
              .then(function () { return window.webln.sendPayment(pr); })
              .then(function () { toast(I18N.t('zap.paid')); })
              .catch(function () { /* user cancelled in the wallet */ });
          }
        }));
      }
      actions.appendChild(el('a', {
        class: 'btn', href: 'lightning:' + pr, text: I18N.t('zap.openLink')
      }));
      actions.appendChild(el('button', {
        class: 'btn', text: I18N.t('zap.copyInvoice'),
        onclick: function () { copyText(pr); }
      }));
      modal.appendChild(actions);
      modal.appendChild(el('p', { class: 'zap-note', text: I18N.t('zap.payHint') }));
      modal.appendChild(el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close }));
    }
  }

  /* Bare uppercase invoice -> Alphanumeric mode keeps the QR version small. */
  function drawQr(holder, text) {
    if (typeof qrcode !== 'function') return false;
    try {
      var qr = qrcode(0, 'M');
      qr.addData(text, /^[A-Z0-9 $%*+./:-]+$/.test(text) ? 'Alphanumeric' : 'Byte');
      qr.make();
      var n = qr.getModuleCount();
      var quiet = 4;
      var scale = Math.max(2, Math.floor(464 / (n + quiet * 2))); /* ~2x the 232px CSS size for crisp rendering */
      var size = (n + quiet * 2) * scale;
      var canvas = el('canvas', { class: 'zap-qr', width: size, height: size, alt: I18N.t('zap.qrAlt') });
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#000';
      for (var r = 0; r < n; r++) {
        for (var c = 0; c < n; c++) {
          if (qr.isDark(r, c)) ctx.fillRect((quiet + c) * scale, (quiet + r) * scale, scale, scale);
        }
      }
      holder.appendChild(canvas);
      return true;
    } catch (e) {
      return false;
    }
  }

  /* ================= wallet: QR payment send / receive ================= */
  /* Reads payment QR codes (camera / image / paste) and covers every Bitcoin
     payment format — not just sats over Lightning: BOLT11 invoices, LNURL-pay,
     Lightning addresses, BIP21 bitcoin: URIs (on-chain BTC amounts, labels and
     messages) and bare on-chain addresses, including unified QRs that embed
     both chains. Receiving shows your Lightning address QR and can create
     amount+message invoices from your own LNURL. */

  var LNADDR_RE = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/;
  var BECH32_ADDR_RE = /^(bc1|tb1|bcrt1)[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{11,90}$/;
  var B58_ADDR_RE = /^[13][a-km-zA-HJ-NP-Z1-9]{25,39}$/;
  var B32_CHARMAP = (function () {
    var m = {}, CH = Nostr.CHARS;
    for (var i = 0; i < CH.length; i++) m[CH[i]] = i;
    return m;
  })();

  /* ---- sats <-> BTC strings (integer math, no float drift) ---- */
  function satsToBtcStr(sats) {
    var s = Math.abs(Math.round(Number(sats) || 0));
    var whole = Math.floor(s / 1e8), frac = s % 1e8;
    if (!frac) return String(whole);
    return whole + '.' + ('00000000' + frac).slice(-8).replace(/0+$/, '');
  }
  function btcStrToSats(str) {
    var m = String(str == null ? '' : str).trim().replace(/,/g, '').match(/^(\d+)(?:\.(\d*))?$/);
    if (!m) return null;
    if (m[2] && m[2].length > 8 && /[1-9]/.test(m[2].slice(8))) return null; /* sub-satoshi */
    var frac = (m[2] || '').slice(0, 8);
    while (frac.length < 8) frac += '0';
    return parseInt(m[1], 10) * 100000000 + parseInt(frac, 10);
  }
  function msatsToSatsStr(msats) {
    var s = Math.round((Number(msats) || 0) / 1000);
    return fmtSats(s);
  }

  /* ---- BOLT11 human-readable part + tagged fields (display only, no sig check) ---- */
  function fiveBits(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var v = B32_CHARMAP[str[i]];
      if (v == null) return null;
      out.push(v);
    }
    return out;
  }
  function fiveToInt(arr) {
    var v = 0;
    for (var i = 0; i < arr.length; i++) v = v * 32 + arr[i];
    return v;
  }
  function fiveToUtf8(arr) {
    var acc = 0, bits = 0, bytes = [];
    for (var i = 0; i < arr.length; i++) {
      acc = (acc << 5) | arr[i];
      bits += 5;
      while (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 0xff); }
    }
    try { return new TextDecoder().decode(new Uint8Array(bytes)); } catch (e) { return ''; }
  }
  function bolt11Details(invoice) {
    var out = { msats: null, desc: null, expiry: 3600, ts: 0 };
    try {
      var s = String(invoice || '').trim().toLowerCase();
      var pos = s.lastIndexOf('1');
      if (pos < 4) return out;
      var hrp = s.slice(0, pos), data = s.slice(pos + 1);
      var m = hrp.match(/^ln[a-z]+(\d*)([munp])?$/);
      if (m && m[1]) {
        var per = m[2] ? { m: 1e8, u: 1e5, n: 1e2, p: 1e1 }[m[2]] : 1e11; /* msats per unit */
        out.msats = parseInt(m[1], 10) * per;
      }
      /* data part: timestamp(7 chars) + tagged fields + signature(104) + checksum(6) */
      var body = data.slice(0, Math.max(0, data.length - 110));
      if (body.length > 7) {
        var ts = fiveBits(body.slice(0, 7));
        if (ts) out.ts = fiveToInt(ts);
        var i = 7;
        while (i + 3 <= body.length) {
          var type = B32_CHARMAP[body[i]];
          var len5 = fiveBits(body.slice(i + 1, i + 3)); /* 10-bit length, two words */
          var len = len5 ? fiveToInt(len5) : -1;
          if (type == null || len < 0 || len > 1023) break;
          var field = body.slice(i + 3, i + 3 + len);
          if (field.length < len) break;
          var f5 = fiveBits(field);
          if (f5) {
            if (type === 13) out.desc = fiveToUtf8(f5); /* 'd' description */
            else if (type === 6) { var x = fiveToInt(f5); if (x > 0) out.expiry = x; } /* 'x' expiry */
          }
          i += 3 + len;
        }
      }
    } catch (e) { /* display-only parse */ }
    return out;
  }

  /* ---- classify pasted/scanned text into a payment target ---- */
  function parsePaymentInput(raw) {
    var s = String(raw || '').trim().replace(/\s+/g, '');
    if (!s) return { type: 'empty' };
    if (/^%[0-9a-f]{2}/i.test(s)) { try { s = decodeURIComponent(s); } catch (e) { /* keep raw */ } }

    var m, rest;
    if ((m = s.match(/^(?:lightning|lno):(.+)$/i))) {
      rest = m[1];
      if (/^lnurl1[a-z0-9]+$/i.test(rest)) return { type: 'lnurl', url: Nostr.lnurlDecode(rest) };
      if (/^lnbc[a-z0-9]+$/i.test(rest)) return { type: 'bolt11', invoice: rest.toLowerCase() };
      if (LNADDR_RE.test(rest)) return { type: 'lnaddr', addr: rest };
      if ((m = rest.match(/^lnurlp:(https:\/\/.+)$/i))) return { type: 'lnurl', url: m[1] };
      return { type: 'unknown', text: s };
    }
    if (/^(bitcoin|BITCOIN):/.test(s)) {
      var q = s.replace(/^(bitcoin):/i, '');
      var qi = q.indexOf('?');
      var addr = (qi >= 0 ? q.slice(0, qi) : q).replace(/^(\/\/)/, '');
      var params = {};
      if (qi >= 0) {
        try {
          new URLSearchParams(q.slice(qi + 1)).forEach(function (v, k) { params[k.toLowerCase()] = v; });
        } catch (e) {
          q.slice(qi + 1).split('&').forEach(function (kv) {
            var kv2 = kv.split('=');
            try { params[decodeURIComponent(kv2[0]).toLowerCase()] = decodeURIComponent(kv2[1] || ''); } catch (e2) { /* skip */ }
          });
        }
      }
      var o = {
        type: 'bip21', addr: addr,
        amountBtc: params.amount || null,
        label: params.label || null,
        message: params.message || null
      };
      if (params.lightning || params.lno) {
        var sub = parsePaymentInput((params.lightning || params.lno).replace(/^(lightning|lno):/i, ''));
        if (sub.type === 'bolt11' || sub.type === 'lnurl' || sub.type === 'lnaddr') o.lightning = sub;
      }
      return o;
    }
    if (/^lnurl1[a-z0-9]+$/i.test(s)) {
      var u = Nostr.lnurlDecode(s);
      return u ? { type: 'lnurl', url: u } : { type: 'unknown', text: s };
    }
    if ((m = s.match(/^lnurlp:(https:\/\/.+)$/i))) return { type: 'lnurl', url: m[1] };
    if (/^lnbc[a-z0-9]+$/i.test(s)) return { type: 'bolt11', invoice: s.toLowerCase() };
    if (LNADDR_RE.test(s)) return { type: 'lnaddr', addr: s };
    if (s === s.toLowerCase() || s === s.toUpperCase()) {
      var a = s.toLowerCase();
      if (BECH32_ADDR_RE.test(a)) return { type: 'onchain', addr: s };
    }
    if (B58_ADDR_RE.test(s)) return { type: 'onchain', addr: s }; /* base58 is mixed-case by nature */
    /* Nostr name-card QRs: offer to open the profile */
    var pk = Nostr.pubkeyFromNpub(s.replace(/^nostr:/i, ''));
    if (!pk) pk = Nostr.pubkeyFromNprofile(s.replace(/^nostr:/i, ''));
    if (pk) return { type: 'npub', pk: pk };
    return { type: 'unknown', text: s };
  }

  /* ---- QR reading via vendored jsQR ---- */
  function jsqrFromImageData(imgData) {
    if (typeof jsQR !== 'function') return null;
    try {
      var r = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
      return (r && r.data) ? r.data : null;
    } catch (e) { return null; }
  }
  function imageToImageData(img, maxSide) {
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    var scale = Math.min(1, maxSide / Math.max(w, h));
    var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
    var c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    var ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, cw, ch);
    return ctx.getImageData(0, 0, cw, ch);
  }
  function decodeQrImageFile(file, cb) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      URL.revokeObjectURL(url);
      cb(jsqrFromImageData(imageToImageData(img, 1200)));
    };
    img.onerror = function () { URL.revokeObjectURL(url); cb(null); };
    img.src = url;
  }

  /* Camera scanner sub-modal; onText(text) fires exactly once on success. */
  function openQrScanner(onText) {
    if (typeof jsQR !== 'function') { toast(I18N.t('wallet.noDecoder')); return; }
    var layer = el('div', { class: 'modal-layer' });
    var modal = el('div', { class: 'modal wallet-modal' });
    var video = el('video', { class: 'wallet-scan-video', playsinline: '' });
    video.muted = true; /* iOS autoplay policy */
    var status = el('p', { class: 'zap-note', text: I18N.t('wallet.cameraBusy') });
    var file = el('input', { type: 'file', accept: 'image/*', hidden: '' });
    var imgBtn = el('button', { class: 'btn', type: 'button', text: I18N.t('wallet.readImage') });
    var cancel = el('button', { class: 'modal-close', text: I18N.t('join.cancel') });
    modal.appendChild(el('h3', { class: 'modal-title', text: I18N.t('wallet.scanTitle') }));
    modal.appendChild(video);
    modal.appendChild(status);
    modal.appendChild(el('div', { class: 'wallet-send-actions', style: 'margin-top:10px' }, [imgBtn, cancel]));
    modal.appendChild(file);
    layer.appendChild(modal);
    document.body.appendChild(layer);

    var stream = null, timer = null, canvas = document.createElement('canvas');
    function stopStream() {
      if (timer) { clearInterval(timer); timer = null; }
      if (stream) stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      stream = null;
    }
    function close() {
      stopStream();
      layer.remove();
      document.removeEventListener('keydown', escClose);
    }
    function escClose(e) { if (e.key === 'Escape') close(); }
    layer.addEventListener('click', function (e) { if (e.target === layer) close(); });
    document.addEventListener('keydown', escClose);
    cancel.addEventListener('click', close);
    imgBtn.addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      if (file.files && file.files[0]) {
        decodeQrImageFile(file.files[0], function (text) {
          if (text) { close(); onText(text); }
          else status.textContent = I18N.t('wallet.qrNotFound');
          file.value = '';
        });
      }
    });

    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
      video.remove();
      status.textContent = I18N.t('wallet.cameraErr');
      return;
    }
    navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } },
      audio: false
    }).then(function (st) {
      stream = st;
      video.srcObject = st;
      status.textContent = I18N.t('wallet.scanHint');
      return video.play();
    }).catch(function () { status.textContent = I18N.t('wallet.cameraErr'); });

    timer = setInterval(function () {
      if (!stream || !video.videoWidth) return;
      var vw = video.videoWidth, vh = video.videoHeight;
      var scale = Math.min(1, 720 / Math.max(vw, vh));
      var w = Math.round(vw * scale), h = Math.round(vh * scale);
      canvas.width = w; canvas.height = h;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, w, h);
      var text = jsqrFromImageData(ctx.getImageData(0, 0, w, h));
      if (text) {
        if (navigator.vibrate) { try { navigator.vibrate(60); } catch (e) { /* ignore */ } }
        close();
        onText(text);
      }
    }, 300);
  }

  /* amount input row with a sats/BTC unit toggle (covers whole-BTC amounts too) */
  function walletAmountRow(minSats, maxSats, initialSats) {
    var unit = 'sats';
    var input = el('input', {
      class: 'modal-input zap-amount', type: 'text', inputmode: 'decimal',
      value: String(initialSats != null ? initialSats : (minSats || 21))
    });
    var unitBtn = el('button', { class: 'wallet-unit-btn', type: 'button', text: 'sats' });
    function toBtc() {
      var v = getSats();
      if (v != null) input.value = satsToBtcStr(v);
    }
    function toSats() {
      var v = btcStrToSats(input.value);
      input.value = v != null ? String(v) : '';
    }
    unitBtn.addEventListener('click', function () {
      if (unit === 'sats') { toBtc(); unit = 'btc'; unitBtn.textContent = 'BTC'; }
      else { toSats(); unit = 'sats'; unitBtn.textContent = 'sats'; }
    });
    function getSats() {
      var v = String(input.value).trim();
      if (unit === 'sats') return /^\d+$/.test(v) ? parseInt(v, 10) : null;
      return btcStrToSats(v);
    }
    return {
      row: el('div', { class: 'zap-amount-row' }, [input, unitBtn]),
      input: input,
      getSats: getSats,
      setSats: function (sats) { input.value = (unit === 'sats') ? String(sats) : satsToBtcStr(sats); },
      min: minSats, max: maxSats
    };
  }

  function openWalletModal() {
    var layer = el('div', { class: 'modal-layer' });
    var modal = el('div', { class: 'modal wallet-modal' });
    layer.appendChild(modal);
    document.body.appendChild(layer);
    function close() {
      layer.remove();
      document.removeEventListener('keydown', escClose);
    }
    function escClose(e) { if (e.key === 'Escape') close(); }
    layer.addEventListener('click', function (e) { if (e.target === layer) close(); });
    document.addEventListener('keydown', escClose);

    var tab = 'send';
    var sendTabBtn = el('button', { class: 'wallet-tab', type: 'button' });
    var recvTabBtn = el('button', { class: 'wallet-tab', type: 'button' });
    var tabs = el('div', { class: 'wallet-tabs' });
    tabs.appendChild(sendTabBtn);
    tabs.appendChild(recvTabBtn);
    var body = el('div', { class: 'wallet-body' });
    modal.appendChild(el('h3', { class: 'modal-title' }, [svgIcon('i-wallet', 'ic'), ' ' + I18N.t('wallet.title')]));
    modal.appendChild(tabs);
    modal.appendChild(body);

    function renderTab() {
      sendTabBtn.className = 'wallet-tab' + (tab === 'send' ? ' on' : '');
      recvTabBtn.className = 'wallet-tab' + (tab === 'receive' ? ' on' : '');
      sendTabBtn.textContent = I18N.t('wallet.sendTab');
      recvTabBtn.textContent = I18N.t('wallet.receiveTab');
      body.innerHTML = '';
      if (tab === 'send') renderSend(body); else renderReceive(body);
    }
    sendTabBtn.addEventListener('click', function () { tab = 'send'; renderTab(); });
    recvTabBtn.addEventListener('click', function () { tab = 'receive'; renderTab(); });
    renderTab();

    /* ---------- helpers shared by the send flows ---------- */

    /* invoice pay screen: QR + webln + lightning: link + copy (like the zap dialog) */
    function renderInvoiceView(holder, msats, pr, opts) {
      opts = opts || {};
      holder.innerHTML = '';
      if (msats != null) {
        holder.appendChild(el('p', { class: 'zap-amount-big', text: msatsToSatsStr(msats) + ' sats' }));
        holder.appendChild(el('p', { class: 'zap-note', text: satsToBtcStr(Math.round(msats / 1000)) + ' BTC' }));
      } else {
        holder.appendChild(el('p', { class: 'zap-amount-big', text: I18N.t('wallet.anyAmount') }));
      }
      (opts.extra || []).forEach(function (n) { if (n) holder.appendChild(n); });
      var qrBox = el('div', { class: 'zap-qr-box', title: I18N.t('zap.copyInvoice') });
      if (drawQr(qrBox, pr)) qrBox.addEventListener('click', function () { copyText(pr); });
      holder.appendChild(qrBox);
      holder.appendChild(el('p', {
        class: 'zap-inv', title: I18N.t('zap.copyInvoice'),
        onclick: function () { copyText(pr); }
      }, [document.createTextNode(pr.slice(0, 24) + '…' + pr.slice(-12))]));
      var actions = el('div', { class: 'zap-actions' });
      if (!opts.noWebln && window.webln && typeof window.webln.sendPayment === 'function') {
        actions.appendChild(el('button', {
          class: 'btn primary', text: I18N.t('zap.payWallet'),
          onclick: function () {
            Promise.resolve(window.webln.enable ? window.webln.enable() : null)
              .catch(function () { /* keep going — sendPayment may still prompt */ })
              .then(function () { return window.webln.sendPayment(pr); })
              .then(function () { toast(I18N.t('zap.paid')); })
              .catch(function () { /* user cancelled in the wallet */ });
          }
        }));
      }
      actions.appendChild(el('a', { class: 'btn', href: 'lightning:' + pr, text: I18N.t('zap.openLink') }));
      actions.appendChild(el('button', { class: 'btn', text: I18N.t('zap.copyInvoice'), onclick: function () { copyText(pr); } }));
      holder.appendChild(actions);
      holder.appendChild(el('p', { class: 'zap-note', text: opts.hint || I18N.t('wallet.payHintSend') }));
      holder.appendChild(el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close }));
    }

    function routePayment(p, holder, status) {
      if (!p || p.type === 'empty') return;
      if (p.type === 'unknown') {
        if (status) status.textContent = I18N.t('wallet.qrInvalid');
        else toast(I18N.t('wallet.qrInvalid'));
        return;
      }
      if (p.type === 'npub') {
        close();
        toast(I18N.t('wallet.npubFound'));
        goHash('#/p/' + p.pk);
        return;
      }
      if (p.type === 'bolt11') { renderBolt11(holder, p.invoice); return; }
      if (p.type === 'lnaddr' || p.type === 'lnurl') { renderLnurlPay(holder, p); return; }
      if (p.type === 'bip21' || p.type === 'onchain') { renderOnchain(holder, p); return; }
    }

    /* BOLT11: amount/description/expiry come from the invoice itself */
    function renderBolt11(holder, invoice) {
      var d = bolt11Details(invoice);
      holder.innerHTML = '';
      var extra = [];
      if (d.desc) extra.push(el('p', { class: 'zap-note', style: 'word-break:break-all', text: I18N.t('wallet.desc') + ': ' + d.desc }));
      var min = Math.max(1, Math.round((d.expiry - (Date.now() / 1000 - d.ts)) / 60));
      extra.push(el('p', { class: 'zap-note', text: I18N.t('wallet.expiry') + ': ' + (min > 0 ? I18N.t('time.m', { n: min }) : '—') }));
      renderInvoiceView(holder, d.msats, invoice, { extra: extra });
    }

    /* LNURL-pay / Lightning address: fetch the pay request, amount+comment form */
    function renderLnurlPay(holder, p) {
      holder.innerHTML = '';
      var loading = el('p', { class: 'modal-sub', text: I18N.t('wallet.fetching') });
      holder.appendChild(loading);
      var url = p.type === 'lnaddr' ? lnurlPayUrl(p.addr) : p.url;
      var P = url ? lnurlFetchJson(url).then(function (j) {
        if (!j || j.status === 'ERROR') throw new Error((j && j.reason) || 'LNURL error');
        if (j.tag !== 'payRequest') {
          var err = new Error('unsupported');
          err.lnurlTag = j.tag;
          throw err;
        }
        return j;
      }) : Promise.reject(new Error('bad lightning address'));
      P.then(function (pay) { buildForm(pay); }).catch(function (err) {
        console.error('[wallet] LNURL load failed:', err);
        loading.remove();
        if (err && err.lnurlTag) {
          holder.appendChild(el('p', { class: 'warn', text: I18N.t('wallet.lnurlUnsupported', { tag: err.lnurlTag }) }));
        } else {
          holder.appendChild(el('p', { class: 'warn', text: I18N.t('zap.loadFailed') + ' (' + ((err && err.message) || 'error') + ')' }));
        }
        holder.appendChild(el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close }));
      });

      function lnurlDesc(pay) {
        try {
          var meta = JSON.parse(pay.metadata || '[]');
          for (var i = 0; i < meta.length; i++) {
            if (meta[i][0] === 'text/plain' && meta[i][1]) return meta[i][1];
          }
        } catch (e) { /* ignore */ }
        return '';
      }
      function buildForm(pay) {
        loading.remove();
        var minSats = Math.max(1, Math.ceil((pay.minSendable || 1000) / 1000));
        var maxSats = Math.max(minSats, Math.floor((pay.maxSendable || 21e9) / 1000));
        var fixed = minSats === maxSats;
        var presets = fixed ? [] : ZAP_PRESETS.filter(function (v) { return v >= minSats && v <= maxSats; });
        if (!fixed && !presets.length) presets = [minSats];
        var canComment = zapCommentMax(pay) > 0;

        var amount = walletAmountRow(fixed ? minSats : 1, fixed ? maxSats : 2.1e15, fixed ? minSats : (presets[0] || minSats));
        var msgInput = el('textarea', {
          class: 'modal-input', rows: 2, maxlength: 180,
          placeholder: I18N.t(canComment ? 'zap.messagePhPlain' : 'wallet.msgNotSent')
        });
        var status = el('span', { class: 'composer-status' });
        var submit = el('button', { class: 'btn primary', text: I18N.t('zap.create') });

        var chips = el('div', { class: 'zap-chips' });
        presets.forEach(function (v) {
          var chip = el('button', {
            class: 'zap-chip' + (v === (presets[0] || minSats) ? ' on' : ''), type: 'button',
            text: fmtSats(v)
          });
          chip.addEventListener('click', function () {
            amount.setSats(v);
            chips.querySelectorAll('.zap-chip').forEach(function (c) { c.classList.remove('on'); });
            chip.classList.add('on');
          });
          chips.appendChild(chip);
        });

        [
          el('p', {
            class: 'modal-sub', style: 'word-break:break-all',
            text: I18N.t('wallet.payTo', { target: p.addr || (url || '') })
          }),
          lnurlDesc(pay) ? el('p', { class: 'zap-note', style: 'word-break:break-all', text: lnurlDesc(pay) }) : null,
          chips,
          amount.row,
          fixed ? el('p', { class: 'zap-note', text: I18N.t('zap.range', { min: fmtSats(minSats), max: fmtSats(maxSats) }) }) : null,
          msgInput,
          el('div', { class: 'join-nsec-row', style: 'justify-content:flex-end;align-items:center' }, [status, submit]),
          el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close })
        ].forEach(function (n) { if (n) holder.appendChild(n); });

        submit.addEventListener('click', function () {
          var sats = amount.getSats();
          if (!sats || sats < minSats || sats > maxSats) {
            status.textContent = I18N.t('zap.range', { min: fmtSats(minSats), max: fmtSats(maxSats) });
            return;
          }
          var msg = msgInput.value.trim();
          submit.disabled = true;
          status.textContent = I18N.t('zap.creating');
          var u = pay.callback + (pay.callback.indexOf('?') >= 0 ? '&' : '?') + 'amount=' + (sats * 1000);
          var maxComment = zapCommentMax(pay);
          if (msg && maxComment > 0) u += '&comment=' + encodeURIComponent(truncateUtf8(msg, maxComment));
          lnurlFetchJson(u).then(function (j) {
            if (!j || j.status === 'ERROR') throw new Error((j && j.reason) || 'LNURL error');
            if (!j.pr || typeof j.pr !== 'string') throw new Error('no invoice');
            toast(I18N.t('zap.created'));
            renderInvoiceView(holder, sats * 1000, j.pr);
          }).catch(function (err) {
            console.error('[wallet] invoice creation failed:', err);
            toast(I18N.t('zap.failed') + ' (' + ((err && err.message) || 'error') + ')');
          }).finally(function () {
            submit.disabled = false;
            status.textContent = '';
          });
        });
      }
    }

    /* on-chain (BIP21 URI or bare address): amount in BTC, message/label shown */
    function renderOnchain(holder, p) {
      holder.innerHTML = '';
      var nodes = [];
      if (p.lightning) {
        nodes.push(el('button', {
          class: 'btn primary', style: 'width:100%',
          text: I18N.t('wallet.lightningToo'),
          onclick: function () {
            if (p.lightning.type === 'bolt11') renderBolt11(holder, p.lightning.invoice);
            else renderLnurlPay(holder, p.lightning);
          }
        }));
        nodes.push(el('p', { class: 'zap-note', text: I18N.t('wallet.lightningFirst') }));
        nodes.push(el('div', { class: 'join-divider' }, [el('span', { text: I18N.t('join.or') })]));
      }
      nodes.push(el('p', { class: 'modal-sub', text: I18N.t('wallet.onchainAddr') }));
      var addrBox = el('div', {
        class: 'wallet-addr-box', title: I18N.t('wallet.copyAddr'),
        onclick: function () { copyText(p.addr); }
      }, [document.createTextNode(p.addr)]);
      nodes.push(addrBox);

      var initialSats = p.amountBtc != null ? btcStrToSats(p.amountBtc) : null;
      var amount = walletAmountRow(1, 2.1e15, initialSats != null ? initialSats : null);
      var status = el('span', { class: 'composer-status' });
      nodes.push(el('p', { class: 'modal-sub', style: 'margin-top:10px', text: I18N.t('wallet.onchainAmount') }));
      nodes.push(amount.row);
      if (p.message || p.label) {
        nodes.push(el('p', {
          class: 'zap-note', style: 'word-break:break-all',
          text: I18N.t('wallet.desc') + ': ' + (p.message || p.label)
        }));
      }
      nodes.push(el('div', { class: 'join-nsec-row', style: 'justify-content:flex-end;align-items:center' }, [status]));
      nodes.push(el('div', { class: 'zap-qr-box', style: 'margin-top:8px' }));
      var qrBox = nodes[nodes.length - 1];
      nodes.push(el('div', { class: 'zap-actions', style: 'margin-top:10px' }));
      var actions = nodes[nodes.length - 1];
      var copyAddr = el('button', { class: 'btn', text: I18N.t('wallet.copyAddr'), onclick: function () { copyText(p.addr); } });
      var copyUri = el('button', { class: 'btn', text: I18N.t('wallet.copyUri') });
      var openUri = el('a', { class: 'btn', text: I18N.t('wallet.openBitcoin') });
      actions.appendChild(copyAddr);
      actions.appendChild(copyUri);
      actions.appendChild(openUri);
      nodes.forEach(function (n) { holder.appendChild(n); });

      function currentUri() {
        var sats = amount.getSats();
        var uri = 'bitcoin:' + p.addr;
        var q = [];
        if (sats != null && sats > 0) q.push('amount=' + satsToBtcStr(sats));
        if (p.label) q.push('label=' + encodeURIComponent(p.label));
        if (p.message) q.push('message=' + encodeURIComponent(p.message));
        return uri + (q.length ? '?' + q.join('&') : '');
      }
      function refresh() {
        var sats = amount.getSats();
        if (sats == null) status.textContent = I18N.t('wallet.badAmount');
        else status.textContent = sats > 0 ? fmtSats(sats) + ' sats' : '';
        var uri = currentUri();
        qrBox.innerHTML = '';
        drawQr(qrBox, uri);
        qrBox.title = uri;
        copyUri.onclick = function () { copyText(uri); };
        openUri.setAttribute('href', uri);
      }
      amount.input.addEventListener('input', refresh);
      refresh();
      holder.appendChild(el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close }));
    }

    /* ---------- send tab ---------- */
    function renderSend(holder) {
      var input = el('textarea', {
        class: 'modal-input', rows: 3,
        placeholder: I18N.t('wallet.inputPh'),
        style: 'font-family:ui-monospace,monospace;font-size:12.5px;word-break:break-all'
      });
      var status = el('span', { class: 'composer-status' });
      var file = el('input', { type: 'file', accept: 'image/*', hidden: '' });
      var camBtn = el('button', { class: 'btn', type: 'button', text: I18N.t('wallet.readCamera') });
      var imgBtn = el('button', { class: 'btn', type: 'button', text: I18N.t('wallet.readImage') });
      var go = el('button', { class: 'btn primary', text: I18N.t('wallet.parseBtn') });

      var result = el('div');
      camBtn.addEventListener('click', function () {
        openQrScanner(function (text) {
          input.value = text;
          submit();
        });
      });
      imgBtn.addEventListener('click', function () { file.click(); });
      file.addEventListener('change', function () {
        if (file.files && file.files[0]) {
          decodeQrImageFile(file.files[0], function (text) {
            if (text) { input.value = text; submit(); }
            else toast(I18N.t('wallet.qrNotFound'));
            file.value = '';
          });
        }
      });
      go.addEventListener('click', submit);
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
      });
      function submit() {
        status.textContent = '';
        routePayment(parsePaymentInput(input.value), result, status);
      }

      holder.appendChild(el('p', { class: 'modal-sub', text: I18N.t('wallet.sendHint') }));
      holder.appendChild(input);
      holder.appendChild(el('div', { class: 'wallet-send-actions', style: 'margin:10px 0' }, [camBtn, imgBtn]));
      holder.appendChild(el('div', { class: 'join-nsec-row', style: 'justify-content:flex-end;align-items:center' }, [status, go]));
      holder.appendChild(file);
      holder.appendChild(result);
    }

    /* ---------- receive tab ---------- */
    function renderReceive(holder) {
      var p = state.me ? getProfile(state.me) : null;
      var addr = (p && p.lud16) ? String(p.lud16).trim() : '';
      if (!addr) {
        holder.appendChild(el('p', { class: 'warn', text: I18N.t('wallet.receiveNoAddr') }));
        holder.appendChild(el('p', { class: 'zap-note', text: state.me ? I18N.t('wallet.receiveSetAddr') : I18N.t('join.subtitle') }));
        holder.appendChild(el('button', {
          class: 'btn primary',
          text: state.me ? I18N.t('menu.editProfile') : I18N.t('join.title'),
          onclick: function () {
            close();
            if (state.me) openProfileModal();
            else join();
          }
        }));
        holder.appendChild(el('button', { class: 'modal-close', text: I18N.t('join.cancel'), onclick: close }));
        return;
      }

      holder.appendChild(el('p', { class: 'modal-sub', text: I18N.t('wallet.myAddr') }));
      var addrBox = el('div', {
        class: 'wallet-addr-box', title: I18N.t('wallet.copyAddr'),
        onclick: function () { copyText(addr); }
      }, [document.createTextNode(addr)]);
      var qrBox = el('div', { class: 'zap-qr-box', title: I18N.t('wallet.copyAddr') });
      if (drawQr(qrBox, 'lightning:' + addr)) qrBox.addEventListener('click', function () { copyText('lightning:' + addr); });
      holder.appendChild(addrBox);
      holder.appendChild(el('div', { class: 'zap-actions', style: 'margin:10px 0' }, [
        el('button', { class: 'btn', text: I18N.t('wallet.copyAddr'), onclick: function () { copyText(addr); } })
      ]));
      holder.appendChild(qrBox);
      holder.appendChild(el('p', { class: 'zap-note', text: I18N.t('wallet.recvHint') }));

      holder.appendChild(el('div', { class: 'join-divider' }, [el('span', { text: I18N.t('wallet.makeInvoice') })]));
      var form = el('div');
      holder.appendChild(form);
      renderReceiveInvoiceForm(form, addr);
    }

    function renderReceiveInvoiceForm(holder, addr) {
      var loading = el('p', { class: 'modal-sub', text: I18N.t('zap.loading') });
      holder.appendChild(loading);
      fetchLnurlPay(addr).then(function (pay) { buildForm(pay); }).catch(function (err) {
        console.error('[wallet] own LNURL load failed:', err);
        loading.remove();
        holder.appendChild(el('p', { class: 'warn', text: I18N.t('zap.loadFailed') + ' (' + ((err && err.message) || 'error') + ')' }));
      });
      function buildForm(pay) {
        loading.remove();
        var minSats = Math.max(1, Math.ceil((pay.minSendable || 1000) / 1000));
        var maxSats = Math.max(minSats, Math.floor((pay.maxSendable || 21e9) / 1000));
        var fixed = minSats === maxSats;
        var presets = fixed ? [] : ZAP_PRESETS.filter(function (v) { return v >= minSats && v <= maxSats; });
        if (!fixed && !presets.length) presets = [minSats];
        var canComment = zapCommentMax(pay) > 0;

        var amount = walletAmountRow(1, 2.1e15, presets[0] || minSats);
        var msgInput = el('textarea', {
          class: 'modal-input', rows: 2, maxlength: 180,
          placeholder: I18N.t(canComment ? 'wallet.commentPh' : 'wallet.msgNotSent')
        });
        var status = el('span', { class: 'composer-status' });
        var submit = el('button', { class: 'btn primary', text: I18N.t('wallet.createInvoice') });

        var chips = el('div', { class: 'zap-chips' });
        presets.forEach(function (v) {
          var chip = el('button', {
            class: 'zap-chip' + (v === (presets[0] || minSats) ? ' on' : ''), type: 'button',
            text: fmtSats(v)
          });
          chip.addEventListener('click', function () {
            amount.setSats(v);
            chips.querySelectorAll('.zap-chip').forEach(function (c) { c.classList.remove('on'); });
            chip.classList.add('on');
          });
          chips.appendChild(chip);
        });

        [
          chips,
          amount.row,
          canComment ? msgInput : el('p', { class: 'zap-note', text: I18N.t('wallet.msgNotSent') }),
          el('div', { class: 'join-nsec-row', style: 'justify-content:flex-end;align-items:center' }, [status, submit])
        ].forEach(function (n) { if (n) holder.appendChild(n); });

        submit.addEventListener('click', function () {
          var sats = amount.getSats();
          if (!sats || sats < minSats || sats > maxSats) {
            status.textContent = I18N.t('zap.range', { min: fmtSats(minSats), max: fmtSats(maxSats) });
            return;
          }
          var msg = canComment ? msgInput.value.trim() : '';
          submit.disabled = true;
          status.textContent = I18N.t('zap.creating');
          var u = pay.callback + (pay.callback.indexOf('?') >= 0 ? '&' : '?') + 'amount=' + (sats * 1000);
          if (msg) u += '&comment=' + encodeURIComponent(truncateUtf8(msg, zapCommentMax(pay)));
          lnurlFetchJson(u).then(function (j) {
            if (!j || j.status === 'ERROR') throw new Error((j && j.reason) || 'LNURL error');
            if (!j.pr || typeof j.pr !== 'string') throw new Error('no invoice');
            toast(I18N.t('zap.created'));
            holder.innerHTML = '';
            renderInvoiceView(holder, sats * 1000, j.pr, { noWebln: true, hint: I18N.t('wallet.recvInvoiceHint') });
          }).catch(function (err) {
            console.error('[wallet] receive invoice failed:', err);
            toast(I18N.t('zap.failed') + ' (' + ((err && err.message) || 'error') + ')');
          }).finally(function () {
            submit.disabled = false;
            status.textContent = '';
          });
        });
      }
    }
  }

  function join() {
    if (window.nostr && typeof window.nostr.getPublicKey === 'function') {
      return window.nostr.getPublicKey().then(function (pk) {
        completeJoin(pk, null);
        return true;
      }).catch(function () {
        toast(I18N.t('join.denied'));
        return false;
      });
    }
    openJoinModal();
    return Promise.resolve(false);
  }

  function completeJoin(pk, nsec) {
    state.me = pk;
    lsSet('me', pk);
    state.nsec = nsec || null;
    lsSet('nsec', state.nsec);
    renderJoinBtn();
    renderComposerAvatar();
    fetchProfiles([pk]);
    loadMyContacts();
    loadMyRelayList();
    syncMyReactions();
    startNotifs();
    renderDmBadge();
    toast(I18N.t('join.done'));
  }

  /* view-only join: identify with an npub (no secret key -> no signing) */
  function completeViewJoin(pk) {
    state.me = pk;
    lsSet('me', pk);
    state.nsec = null;
    lsSet('nsec', null);
    renderJoinBtn();
    renderComposerAvatar();
    fetchProfiles([pk]);
    loadMyContacts();
    loadMyRelayList();
    syncMyReactions();
    startNotifs();
    renderDmBadge();
    toast(I18N.t('join.viewJoined'));
  }

  function leave() {
    state.me = null;
    lsSet('me', null);
    state.nsec = null;
    lsSet('nsec', null);
    myRelayList = { read: [], write: [], ts: 0 };
    lsSet('myrelays', null);
    peerInboxCache.clear();
    applyMyContacts([], 0);
    stopNotifs();
    renderDmBadge();
    renderJoinBtn();
    renderComposerAvatar();
    toast(I18N.t('join.left'));
  }

  var pendingKey = null;
  function openJoinModal() {
    $('join-generated').hidden = true;
    $('join-generate').hidden = false;
    $('join-nsec-input').value = '';
    $('join-npub-input').value = '';
    $('join-modal').hidden = false;
  }
  function closeJoinModal() {
    $('join-modal').hidden = true;
    $('join-nsec-input').value = '';  /* don't leave key material sitting in the DOM */
    $('join-nsec-show').value = '';
    pendingKey = null;
  }

  function renderJoinBtn() {
    var btn = $('join-btn');
    if (!btn) return;
    btn.innerHTML = '';
    btn.hidden = false;
    if (state.me) {
      var p = getProfile(state.me);
      if (p && p.picture) {
        var img = el('img', { class: 'avatar-mini', alt: '', referrerpolicy: 'no-referrer' });
        img.src = p.picture;
        img.onerror = function () { img.replaceWith(joinAvatarFallback(p)); };
        btn.appendChild(img);
      } else {
        btn.appendChild(joinAvatarFallback(p));
      }
      btn.title = I18N.t('menu.myProfile');
    } else {
      btn.appendChild(el('span', { text: I18N.t('join') }));
      btn.title = I18N.t('join.hint');
    }
  }

  function joinAvatarFallback(p) {
    var hue = parseInt(state.me.slice(0, 4), 16) % 360;
    return el('div', {
      class: 'avatar-fallback-mini',
      style: 'background:hsl(' + hue + ',52%,44%)'
    }, [((profileName(p) || 'N')[0] || 'N').toUpperCase()]);
  }

  function openJoinMenu(anchor) {
    var layer = $('menu-layer');
    layer.hidden = false;
    layer.innerHTML = '';
    var menu = el('div', { class: 'menu' });
    var npub = Nostr.npubFromPubkey(state.me);
    menu.appendChild(el('div', { class: 'menu-item', style: 'cursor:default;font-weight:600' },
      [el('span', { text: npub ? npub.slice(0, 16) + '…' : state.me.slice(0, 12) })]));
    if (!state.nsec && !(window.nostr && window.nostr.signEvent)) {
      /* view-only identity (npub login): show state + offer adding the secret key */
      menu.appendChild(el('div', { class: 'menu-item', style: 'cursor:default' }, [
        svgIcon('i-eye'),
        el('span', { style: 'color:var(--muted);font-size:12px', text: I18N.t('join.viewOnly') })
      ]));
      menu.appendChild(el('button', {
        class: 'menu-item',
        onclick: function (e) { e.stopPropagation(); closeMenu(); openJoinModal(); }
      }, [svgIcon('i-user'), el('span', { text: I18N.t('join.addKey') })]));
    }
    menu.appendChild(el('div', { class: 'menu-sep' }));
    menu.appendChild(el('button', {
      class: 'menu-item',
      onclick: function (e) { e.stopPropagation(); closeMenu(); goHash('#/p/' + state.me); }
    }, [svgIcon('i-user'), el('span', { text: I18N.t('menu.myProfile') })]));
    menu.appendChild(el('button', {
      class: 'menu-item',
      onclick: function (e) { e.stopPropagation(); closeMenu(); openProfileModal(); }
    }, [svgIcon('i-compose'), el('span', { text: I18N.t('menu.editProfile') })]));
    menu.appendChild(el('button', {
      class: 'menu-item',
      onclick: function (e) { e.stopPropagation(); closeMenu(); location.hash = '#/reactions'; }
    }, [svgIcon('i-heart'), el('span', { text: I18N.t('menu.reactions') })]));
    if (state.nsec) {
      menu.appendChild(el('button', {
        class: 'menu-item',
        onclick: function (e) { e.stopPropagation(); closeMenu(); openBackupModal(); }
      }, [svgIcon('i-copy'), el('span', { text: I18N.t('backup.menuItem') })]));
    }
    menu.appendChild(el('button', {
      class: 'menu-item danger',
      onclick: function (e) { e.stopPropagation(); closeMenu(); leave(); }
    }, [svgIcon('i-mute'), el('span', { text: I18N.t('menu.leave') })]));
    layer.appendChild(menu);
    var rect = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(rect.left - 150, window.innerWidth - 250)) + 'px';
    menu.style.top = (rect.bottom + 6) + 'px';
    layer.addEventListener('click', closeMenu);
    function closeMenu() {
      layer.hidden = true;
      layer.innerHTML = '';
      layer.removeEventListener('click', closeMenu);
    }
  }

  function initJoin() {
    /* restore a site-local key from a previous session */
    if (state.nsec) {
      var priv = NostrSigner.privFromNsec(state.nsec);
      var pk = priv ? NostrSigner.pubkeyFromPriv(priv) : null;
      if (pk) state.me = pk;
      else { state.nsec = null; lsSet('nsec', null); }
    }
    renderJoinBtn();
    $('join-btn').addEventListener('click', function (e) {
      e.stopPropagation();
      if (state.me) goHash('#/p/' + state.me);
      else join();
    });
    $('join-close').addEventListener('click', closeJoinModal);
    $('join-modal').addEventListener('click', function (e) { if (e.target === this) closeJoinModal(); });
    $('join-generate').addEventListener('click', function () {
      pendingKey = NostrSigner.generate();
      $('join-nsec-show').value = pendingKey.nsec;
      $('join-generated').hidden = false;
      $('join-generate').hidden = true;
    });
    $('join-copy-nsec').addEventListener('click', function () {
      copyText(pendingKey ? pendingKey.nsec : '');
    });
    $('join-confirm').addEventListener('click', function () {
      if (!pendingKey) return;
      completeJoin(pendingKey.pubkey, pendingKey.nsec);
      pendingKey = null;
      closeJoinModal();
    });
    $('join-nsec-go').addEventListener('click', function () {
      var v = $('join-nsec-input').value.trim();
      var priv = v ? NostrSigner.privFromNsec(v) : null;
      var pk = priv ? NostrSigner.pubkeyFromPriv(priv) : null;
      if (!pk) { toast(I18N.t('join.invalidNsec')); return; }
      completeJoin(pk, v); /* store the pasted nsec (was: null -> key never saved) */
      closeJoinModal();
    });
    $('join-npub-go').addEventListener('click', function () {
      var pk = directPubkey($('join-npub-input').value.trim());
      if (!pk) { toast(I18N.t('join.invalidNpub')); return; }
      completeViewJoin(pk);
      closeJoinModal();
    });
    $('join-restore-open').addEventListener('click', function () {
      closeJoinModal();
      openRestoreModal();
    });
  }

  /* ================= list / masonry view toggle ================= */

  function refreshViewModeBtn() {
    /* buttons show the mode they will switch TO (matches the tooltip / initial HTML) */
    var icon = state.viewMode === 'grid' ? '#i-list' : '#i-grid';
    var use = $('viewmode-icon-use');
    if (use) use.setAttribute('href', icon);
    var bn = $('bn-viewmode-icon');
    if (bn) bn.setAttribute('href', icon);
    var title = state.viewMode === 'grid' ? I18N.t('view.list') : I18N.t('view.grid');
    var btn = $('viewmode-btn');
    if (btn) {
      btn.title = title;
      btn.setAttribute('aria-label', title);
    }
    var bnBtn = $('bn-viewmode');
    if (bnBtn) {
      bnBtn.title = title;
      bnBtn.setAttribute('aria-label', title);
    }
  }

  function toggleViewMode() {
    state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
    lsSet('viewMode', state.viewMode);
    refreshViewModeBtn();
    toast(I18N.t(state.viewMode === 'list' ? 'view.listOn' : 'view.gridOn'));
    var fk = feedKeyFor(state.route);
    var f = state.feeds.get(fk);
    if (f && f.loaded) renderFeed(fk);
    var cur = state.feeds.get(feedKeyFor(state.route));
    if (cur) cur.pending = 0;
    updatePill(0);
  }

  function initViewMode() {
    refreshViewModeBtn();
    $('viewmode-btn').addEventListener('click', toggleViewMode);
    var bn = $('bn-viewmode');
    if (bn) bn.addEventListener('click', toggleViewMode);
  }

  /* ================= profile editing (kind 0) ================= */

  function openProfileModal() {
    if (!state.me) { join(); return; }
    var p = getProfile(state.me) || {};
    $('edit-display-name').value = p.display_name || '';
    $('edit-name').value = p.name || '';
    $('edit-about').value = p.about || '';
    $('edit-picture').value = p.picture || '';
    $('edit-lud16').value = p.lud16 || '';
    renderAvatarPreview($('edit-picture').value.trim());
    $('profile-modal').hidden = false;
  }

  function fallbackAvatarEl() {
    var hue = parseInt((state.me || '0').slice(0, 4), 16) % 360;
    return el('div', { class: 'avatar-fallback', style: 'background:hsl(' + hue + ',52%,44%)' }, ['?']);
  }

  function renderAvatarPreview(url) {
    var holder = $('edit-avatar-preview');
    holder.innerHTML = '';
    if (url) {
      var img = el('img', { class: 'avatar', alt: '', referrerpolicy: 'no-referrer' });
      img.src = url;
      img.onerror = function () {
        holder.innerHTML = '';
        holder.appendChild(fallbackAvatarEl());
      };
      holder.appendChild(img);
    } else {
      holder.appendChild(fallbackAvatarEl());
    }
  }

  function saveProfile() {
    var signer = state.me ? getSigner() : null;
    if (!signer) { $('profile-modal').hidden = true; join(); return; }
    var prev = getProfile(state.me) || {};
    var meta = {};
    ['banner', 'nip05', 'website'].forEach(function (k) { if (prev[k]) meta[k] = prev[k]; });
    var dn = $('edit-display-name').value.trim();
    var nm = $('edit-name').value.trim();
    var ab = $('edit-about').value.trim();
    var pic = $('edit-picture').value.trim();
    if (dn) meta.display_name = dn;
    if (nm) meta.name = nm;
    if (ab) meta.about = ab;
    if (pic) meta.picture = pic;
    /* Lightning address (empty = remove): name@domain -> lud16, lnurl1… -> lud06 */
    var lud = $('edit-lud16').value.trim();
    if (lud) {
      if (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(lud)) meta.lud16 = lud;
      else if (/^lnurl1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/i.test(lud)) meta.lud06 = lud;
      else { toast(I18N.t('profile.lud16Invalid')); return; }
    }
    var btn = $('edit-save');
    btn.disabled = true;
    signer.signEvent({
      kind: 0,
      content: JSON.stringify(meta),
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      pubkey: state.me
    }).then(function (signed) {
      pool.publish(signed);
      var rec = {
        pk: state.me, ts: signed.created_at,
        name: meta.name || '', display_name: meta.display_name || '',
        about: meta.about || '', picture: meta.picture || '',
        banner: meta.banner || '', nip05: meta.nip05 || '',
        website: meta.website || '', lud16: meta.lud16 || meta.lud06 || ''
      };
      state.profiles.set(state.me, rec);
      queueProfileSave();
      updatePostHeaders(state.me);
      renderJoinBtn();
      renderComposerAvatar();
      if (state.route.view === 'profile' && state.route.pubkey === state.me) updateProfileHead(state.me);
      toast(pool.status().open ? I18N.t('profile.saved') : I18N.t('profile.savedNoRelay'));
      $('profile-modal').hidden = true;
    }).catch(function (e) {
      console.error(e);
      toast(I18N.t('profile.saveFailed'));
    }).finally(function () { btn.disabled = false; });
  }

  function initProfileModal() {
    $('profile-close').addEventListener('click', function () { $('profile-modal').hidden = true; });
    $('profile-modal').addEventListener('click', function (e) { if (e.target === this) $('profile-modal').hidden = true; });
    $('edit-picture').addEventListener('input', function () { renderAvatarPreview(this.value.trim()); });
    $('edit-save').addEventListener('click', saveProfile);
    $('edit-avatar-upload').addEventListener('click', function () { $('edit-avatar-file').click(); });
    $('edit-avatar-file').addEventListener('change', function () {
      var f = (this.files || [])[0];
      this.value = '';
      if (!f) return;
      if (f.size > 25 * 1024 * 1024) { toast(I18N.t('compose.tooLarge')); return; }
      var signer = state.me ? getSigner() : null;
      if (!signer) { join(); return; }
      var btn = $('edit-avatar-upload');
      btn.disabled = true;
      fileMeta(f).then(function (meta) {
        /* profile icons must outlive the session: never fall back to expiring storage */
        return uploadMedia(meta, signer, { permanentOnly: true }).then(function (r) {
          $('edit-picture').value = r.url;
          renderAvatarPreview(r.url);
          toast(I18N.t('profile.iconUploaded'));
        });
      }).catch(function (e) {
        console.error(e);
        toast(I18N.t('compose.uploadFailed'));
      }).finally(function () { btn.disabled = false; });
    });
  }

  /* ================= composer: kind 1 posting + media ================= */

  /* The reply button opens the thread view, whose reply box (buildReplyBox)
     carries the NIP-10 tags. The top composer always posts standalone —
     arming it with a hidden reply target made ordinary posts turn into
     accidental self-replies. */

  var UPLOAD_URL = 'https://nostr.build/api/v2/upload/files';
  /* Provider chain: permanent first, then longer-lived, then shortest. */
  var UPLOAD_PROVIDERS = [
    {
      name: 'nostr.build', temporary: false,
      upload: function (item, signer) {
        var auth = { kind: 27235, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['u', UPLOAD_URL], ['method', 'POST']], pubkey: state.me };
        return signer.signEvent(auth).then(function (signed) {
          var fd = new FormData();
          fd.append('file', item.file, item.file.name || 'upload');
          return fetch(UPLOAD_URL, {
            method: 'POST',
            headers: { 'Authorization': 'Nostr ' + b64u(JSON.stringify(signed)) },
            body: fd
          });
        }).then(function (r) {
          if (!r.ok) throw new Error('upload http ' + r.status);
          return r.json();
        }).then(function (j) {
          var url = j && j.data ? (Array.isArray(j.data) ? (j.data[0] && j.data[0].url) : j.data.url) : null;
          url = url || (j && j.url);
          if (!url) throw new Error('upload: no url in response');
          return url;
        });
      }
    },
    {
      name: 'litterbox', temporary: true, /* 72h retention */
      upload: function (item) {
        var fd = new FormData();
        fd.append('reqtype', 'fileupload');
        fd.append('time', '72h');
        fd.append('fileToUpload', item.file, item.file.name || 'upload');
        return fetch('https://litterbox.catbox.moe/resources/internals/api.php', { method: 'POST', body: fd })
          .then(function (r) {
            if (!r.ok) throw new Error('upload http ' + r.status);
            return r.text();
          })
          .then(function (t) {
            var u = t.trim();
            if (!/^https?:\/\//.test(u)) throw new Error('upload: bad response');
            return u;
          });
      }
    },
    {
      name: 'tmpfiles', temporary: true, /* 60min retention */
      upload: function (item) {
        var fd = new FormData();
        fd.append('file', item.file, item.file.name || 'upload');
        return fetch('https://tmpfiles.org/api/v1/upload', { method: 'POST', body: fd })
          .then(function (r) {
            if (!r.ok) throw new Error('upload http ' + r.status);
            return r.json();
          })
          .then(function (j) {
            var u = j && j.data && j.data.url;
            if (!u) throw new Error('upload: no url in response');
            return u.replace('tmpfiles.org/', 'tmpfiles.org/dl/'); /* direct link */
          });
      }
    }
  ];
  var pendingFiles = []; /* {file, url(objectURL), isVideo, dim, sha} */

  function b64u(str) { return btoa(unescape(encodeURIComponent(str))); }

  function renderComposerAvatar() {
    var holder = $('composer-avatar');
    if (!holder) return;
    holder.innerHTML = '';
    if (state.me) {
      var p = getProfile(state.me);
      var av = el('a', { href: '#/p/' + state.me, 'aria-label': 'profile', style: 'flex:none;line-height:0' });
      if (p && p.picture) {
        var img = el('img', { class: 'avatar', alt: '', referrerpolicy: 'no-referrer' });
        img.src = p.picture;
        img.onerror = function () { img.replaceWith(joinAvatarFallback(p)); };
        av.appendChild(img);
      } else av.appendChild(joinAvatarFallback(p));
      holder.appendChild(av);
    } else {
      holder.appendChild(el('div', {
        class: 'avatar-fallback', style: 'background:var(--bg-soft);color:var(--muted)'
      }, ['?']));
    }
    /* view-only identity (npub login): hint that posting needs the secret key */
    var hint = $('composer-status');
    if (hint) {
      hint.textContent = (state.me && !state.nsec && !(window.nostr && window.nostr.signEvent))
        ? I18N.t('compose.viewOnlyHint')
        : '';
    }
  }

  function renderAttachPreviews() {
    var box = $('attach-previews');
    box.innerHTML = '';
    pendingFiles.forEach(function (item, i) {
      var thumb = el('div', { class: 'attach-thumb' });
      if (item.isVideo) {
        thumb.appendChild(el('video', { src: item.url, muted: '', playsinline: '' }));
        thumb.appendChild(el('div', { class: 'video-badge' }, [svgIcon('i-play')]));
      } else {
        thumb.appendChild(el('img', { src: item.url, alt: '' }));
      }
      thumb.appendChild(el('button', {
        class: 'remove', text: '✕', 'aria-label': 'remove',
        onclick: function () {
          URL.revokeObjectURL(item.url);
          pendingFiles.splice(i, 1);
          renderAttachPreviews();
        }
      }));
      box.appendChild(thumb);
    });
  }

  function fileMeta(file) {
    return file.arrayBuffer().then(function (buf) {
      return crypto.subtle.digest('SHA-256', buf).then(function (h) {
        var sha = Array.from(new Uint8Array(h)).map(function (b) {
          return (b < 16 ? '0' : '') + b.toString(16);
        }).join('');
        var url = URL.createObjectURL(file);
        var isVideo = /^video\//.test(file.type) || /\.(mp4|webm|mov|m4v)$/i.test(file.name);
        var meta = { file: file, url: url, isVideo: isVideo, dim: '', sha: sha };
        if (!isVideo && /^image\//.test(file.type) && window.createImageBitmap) {
          return createImageBitmap(file).then(function (bmp) {
            meta.dim = bmp.width + 'x' + bmp.height;
            return meta;
          }).catch(function () { return meta; });
        }
        return meta;
      });
    });
  }

  /* Tries each provider in order; resolves {url, temporary} or rejects when all fail.
     opts.permanentOnly skips expiring providers (profile icons must not rot). */
  function uploadMedia(item, signer, opts) {
    var permanentOnly = !!(opts && opts.permanentOnly);
    var idx = 0;
    function attempt() {
      while (idx < UPLOAD_PROVIDERS.length && permanentOnly && UPLOAD_PROVIDERS[idx].temporary) idx++;
      if (idx >= UPLOAD_PROVIDERS.length) return Promise.reject(new Error('upload failed: all providers'));
      var p = UPLOAD_PROVIDERS[idx++];
      return Promise.resolve().then(function () { return p.upload(item, signer); })
        .then(function (url) { return { url: url, temporary: !!p.temporary }; })
        .catch(function (e) {
          console.warn('[upload] ' + p.name + ' failed:', e && e.message);
          return attempt();
        });
    }
    return attempt();
  }

  function insertOwnPost(ev) {
    state.cache.set(ev.id, ev);
    ['home', 'explore'].forEach(function (k) {
      var f = state.feeds.get(k);
      if (f) insertSorted(f, ev);
    });
    var fk = feedKeyFor(state.route);
    var f = state.feeds.get(fk);
    if (f && isFeedActive(fk) && passGate(fk, ev)) {
      var li = renderPost(ev, { animate: true, grid: useGrid() });
      if (useGrid()) {
        var col = document.querySelector('#feed .m-col') || $('feed');
        col.insertBefore(li, col.firstChild);
      } else {
        $('feed').insertBefore(li, $('feed').firstChild);
      }
      ensureCounts([ev.id]);
      fetchProfiles([ev.pubkey]);
    }
  }

  var posting = false;
  function submitPost() {
    if (posting) return Promise.resolve();
    var signer = state.me ? getSigner() : null;
    if (!signer) { join(); return Promise.resolve(); }
    var textEl = $('composer-text');
    var text = textEl.value.trim();
    if (!text && !pendingFiles.length) return Promise.resolve();
    posting = true;
    var btn = $('composer-submit'), status = $('composer-status');
    btn.disabled = true;
    var urls = [];
    var usedTemp = false;
    var chain = Promise.resolve();
    pendingFiles.forEach(function (item, i) {
      chain = chain.then(function () {
        status.textContent = I18N.t('compose.uploading') + ' (' + (i + 1) + '/' + pendingFiles.length + ')';
        return uploadMedia(item, signer).then(function (r) {
          urls.push(r.url);
          if (r.temporary) usedTemp = true;
        });
      });
    });
    return chain.then(function () {
      status.textContent = I18N.t('compose.posting');
      var content = text;
      if (urls.length) content += (content ? '\n' : '') + urls.join('\n');
      var tags = dedupeTags(mentionTagsFor(content).concat(urls.map(function (u, idx) {
        var it = pendingFiles[idx];
        var parts = ['url ' + u];
        if (it.file.type) parts.push('m ' + it.file.type);
        if (it.dim) parts.push('dim ' + it.dim);
        if (it.sha) parts.push('x ' + it.sha);
        return ['imeta', parts.join(' ')];
      })));
      return signer.signEvent({
        kind: 1, content: content,
        created_at: Math.floor(Date.now() / 1000),
        tags: tags, pubkey: state.me
      });
    }).then(function (signed) {
      pool.publish(signed);
      insertOwnPost(signed);
      toast(I18N.t('compose.posted'));
      if (usedTemp) setTimeout(function () { toast(I18N.t('compose.tempNote')); }, 1900);
      textEl.value = '';
      mentionPicked = [];
      autoGrow();
      pendingFiles.forEach(function (it) { URL.revokeObjectURL(it.url); });
      pendingFiles = [];
      renderAttachPreviews();
    }).catch(function (e) {
      console.error(e);
      var msg = String(e && e.message || '');
      toast(msg.indexOf('upload') === 0 ? I18N.t('compose.uploadFailed') : I18N.t('compose.failed'));
    }).finally(function () {
      posting = false;
      btn.disabled = false;
      status.textContent = '';
    });
  }

  function autoGrow() {
    var t = $('composer-text');
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 240) + 'px';
  }

  function initComposer() {
    attachMentionAutocomplete($('composer-text'));
    $('composer-attach').addEventListener('click', function () { $('composer-file').click(); });
    $('composer-file').addEventListener('change', function () {
      var files = Array.from(this.files || []);
      this.value = '';
      var chain = Promise.resolve();
      files.forEach(function (f) {
        chain = chain.then(function () {
          if (f.size > 25 * 1024 * 1024) { toast(I18N.t('compose.tooLarge')); return; }
          if (pendingFiles.length >= 4) { toast(I18N.t('compose.tooMany')); return; }
          return fileMeta(f).then(function (meta) { pendingFiles.push(meta); });
        });
      });
      chain.then(renderAttachPreviews);
    });
    $('composer-text').addEventListener('input', autoGrow);
    $('composer-text').addEventListener('focus', function () { if (!state.me) join(); });
    $('composer-submit').addEventListener('click', submitPost);
    var bn = $('bn-post');
    if (bn) bn.addEventListener('click', function () {
      if ($('composer').hidden) location.hash = '#/home';
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setTimeout(function () { $('composer-text').focus(); }, 350);
    });
  }

  /* ================= my reactions view ================= */

  function startReactions(f, seq) {
    setStatus('connecting');
    if (!state.me) {
      /* deferred: renderFeed() in onRoute clears #feed synchronously — render after it */
      setTimeout(function () {
        if (seq !== state.viewSeq) return;
        f.loaded = true;
        clearTimeout(f.offlineTimer);
        var feedEl = $('feed');
        feedEl.innerHTML = '';
        feedEl.appendChild(el('div', { class: 'empty' }, [
          svgIcon('i-heart'),
          el('p', { text: I18N.t('reactions.joinFirst') })
        ]));
        setStatus('live');
      }, 30);
      return;
    }
    var byTarget = new Map(); /* target note id -> {ev(kind7)} (latest wins) */
    var fetched = false; /* fetch the notes exactly once: relay EOSEs arrive spread out and each would re-run the round */
    pool.sub([{ kinds: [7], authors: [state.me], limit: 200 }], {
      relays: syncRelays(), timeoutMs: 9000,
      onevent: function (ev) {
        var tid = targetsOfEvent(ev)[0];
        if (!tid) return;
        var prev = byTarget.get(tid);
        if (!prev || ev.created_at >= prev.created_at) byTarget.set(tid, ev);
      },
      oneose: function () { if (!f._finishT && !fetched) f._finishT = setTimeout(fetchNotes, 1500); }
    });
    setTimeout(fetchNotes, 9500);

    function fetchNotes() {
      if (fetched) return;
      fetched = true;
      clearTimeout(f._finishT); f._finishT = null;
      /* merge local history relays may not echo yet */
      Object.keys(state.myReactions).forEach(function (id) {
        if (!byTarget.has(id)) {
          byTarget.set(id, { id: 'local:' + id, created_at: state.myReactionsTs[id] || Math.floor(Date.now() / 1000), kind: 7, content: state.myReactions[id], tags: [['e', id]], pubkey: state.me });
        }
      });
      var ids = Array.from(byTarget.keys()).slice(0, 60);
      var notes = new Map();
      if (!ids.length) return finish(notes);
      var pending = Math.ceil(ids.length / 20);
      for (var i = 0; i < ids.length; i += 20) {
        (function (chunk) {
          var eosed = false; /* oneose fires once per relay — count the chunk once */
          pool.sub([{ ids: chunk }], {
            relays: syncRelays(), timeoutMs: 7000,
            onevent: function (ev) { notes.set(ev.id, ev); },
            oneose: function () { if (!eosed) { eosed = true; if (--pending <= 0) finish(notes); } }
          });
        })(ids.slice(i, i + 20));
      }
      setTimeout(function () { finish(notes); }, 7500);
    }

    function finish(notes) {
      if (seq !== state.viewSeq || !isFeedActive('reactions')) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      renderReactionsList(byTarget, notes, seq);
      setStatus('live');
      var ids = Array.from(notes.keys());
      ensureCounts(ids.slice(0, 40));
      fetchProfiles(ids.map(function (id) { return notes.get(id).pubkey; }));
    }
  }

  function renderReactionsList(byTarget, notes, seq) {
    if (seq !== state.viewSeq) return;
    var feedEl = $('feed');
    feedEl.innerHTML = '';
    feedEl.classList.remove('grid-mode');
    var entries = Array.from(byTarget.entries()).sort(function (a, b) {
      return (b[1].created_at || 0) - (a[1].created_at || 0);
    });
    entries.forEach(function (pair) {
      var note = notes.get(pair[0]);
      var removed = pair[1].content === '-';
      var marker = el('li', { class: 'reaction-marker' + (removed ? ' off' : '') }, [
        svgIcon('i-heart'),
        el('span', { text: I18N.t(removed ? 'reactions.off' : 'reactions.on') + ' · ' + timeAgo(pair[1].created_at) })
      ]);
      if (note && !state.muted.has(note.pubkey)) {
        feedEl.appendChild(marker);
        feedEl.appendChild(renderPost(note));
      } else if (note) {
        /* muted author: skip the entry entirely */
      } else {
        feedEl.appendChild(marker);
        feedEl.appendChild(el('li', { class: 'quote-unavailable', style: 'padding: 6px 16px 12px' },
          [el('span', { text: I18N.t('quoted.unavailable') })]));
      }
    });
    if (!feedEl.children.length) {
      feedEl.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-heart'),
        el('p', { text: I18N.t('reactions.empty') })
      ]));
    }
  }

  /* ================= profile view ================= */

  /* does this profile follow me? filled from their latest kind 3 (session cache) */
  var followsMe = new Map(); /* pk -> true|false */

  function followsMeBadge(pk) {
    if (!state.me || pk === state.me || followsMe.get(pk) !== true) return null;
    return el('span', { class: 'follows-me-badge', text: I18N.t('profile.followsYou') });
  }

  function startProfile(route, f, seq) {
    var pk = route.pubkey;
    fetchProfiles([pk]);
    renderProfileHead(pk);
    /* following / followers (best effort, deduped by author — muted excluded) */
    var best = 0;
    pool.sub([{ kinds: [3], authors: [pk], limit: 1 }], {
      relays: ALL_RELAYS, timeoutMs: 7000,
      onevent: function (ev) {
        if (ev.created_at < best) return;
        best = ev.created_at;
        var n = 0;
        (ev.tags || []).forEach(function (t) {
          if (t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1] || '') && !state.muted.has(t[1])) n++;
        });
        setStatCount(pk, 'following', n);
        /* "フォローされています" badge: their latest contact list decides */
        var follows = !!state.me && pk !== state.me && (ev.tags || []).some(function (t) {
          return t[0] === 'p' && t[1] === state.me;
        });
        var had = followsMe.get(pk);
        followsMe.set(pk, follows);
        if ((had === true) !== follows) updateProfileHead(pk); /* badge appeared / disappeared */
      }
    });
    var fmap = new Map(); /* follower author -> latest kind 3 created_at */
    pool.sub([{ kinds: [3], '#p': [pk], limit: 400 }], {
      relays: ALL_RELAYS, timeoutMs: 7000,
      onevent: function (ev) {
        if (state.muted.has(ev.pubkey)) return;
        var prev = fmap.get(ev.pubkey);
        if (prev != null && prev >= ev.created_at) return;
        fmap.set(ev.pubkey, ev.created_at);
        setStatCount(pk, 'followers', fmap.size);
      }
    });
  }

  function renderProfileHead(pk) {
    var head = $('view-head');
    /* banner block lives inside the feed as a non-post element */
    var p = getProfile(pk);
    var npub = Nostr.npubFromPubkey(pk) || pk;
    var banner = el('div', { class: 'profile-banner' });
    if (p && p.banner && /^https?:\/\//.test(p.banner)) {
      banner.style.backgroundImage = 'url("' + p.banner.replace(/"/g, '%22') + '")';
    }
    var avatarInner;
    if (p && p.picture) {
      avatarInner = el('img', { class: 'avatar', alt: '', referrerpolicy: 'no-referrer' });
      avatarInner.src = p.picture;
      avatarInner.onerror = function () { avatarFallback(avatarInner, pk); };
    } else {
      var hue = parseInt(pk.slice(0, 4), 16) % 360;
      avatarInner = el('div', { class: 'avatar-fallback', style: 'background:hsl(' + hue + ',52%,44%)' },
        [((profileName(p) || '?')[0] || '?').toUpperCase()]);
    }
    var bioParts = p && p.about ? renderContent({ content: p.about, tags: [] }) : null;

    var meta = el('div', { class: 'profile-meta' });
    if (p && p.website) meta.appendChild(el('a', { href: p.website, target: '_blank', rel: 'noopener noreferrer nofollow' }, [svgIcon('i-external'), ' ' + urlDisplay(p.website)]));
    if (p && p.lud16) meta.appendChild(el('span', {
      class: 'profile-zap', title: I18N.t('profile.lightning'),
      onclick: function () { openZapDialog({ pk: pk }); }
    }, [svgIcon('i-zap'), ' ' + p.lud16]));

    var holder = el('div', { class: 'profile-head' }, [
      banner,
      el('div', { class: 'profile-main' }, [
        el('div', { class: 'profile-avatar-row' }, [
          avatarInner,
          el('div', { class: 'profile-actions' }, [
            (p && p.lud16) ? el('button', {
              class: 'btn follow-btn zap-btn', title: I18N.t('zap.title'),
              onclick: function (e) { e.preventDefault(); e.stopPropagation(); openZapDialog({ pk: pk }); }
            }, [svgIcon('i-zap'), el('span', { text: I18N.t('post.zap') })]) : null,
            pk === state.me ? el('button', {
              class: 'btn follow-btn', title: I18N.t('join.joined'),
              onclick: function (e) { e.stopPropagation(); openJoinMenu(e.currentTarget); }
            }, [svgIcon('i-more')]) : followBtn(pk)
          ])
        ]),
        el('div', { class: 'profile-name' }, [
          el('bdi', { text: profileName(p) || shortNpub(pk) }),
          p && p.nip05Ok ? svgIcon('i-verify', 'ic p-verify') : null,
          followsMeBadge(pk)
        ]),
        el('div', { class: 'profile-npub', title: npub, onclick: function () { copyText(npub); }, text: npub }),
        bioParts ? el('div', { class: 'profile-bio' }, [bioParts.body]) : null,
        meta,
        el('div', { class: 'profile-stats' }, [
          el('span', {
            class: 'stat-btn', title: I18N.t('people.followingTitle'),
            onclick: function () { openPeopleModal('following', pk); }
          }, [el('b', { 'data-stat': 'following', text: cachedCountText(pk, 'following') }), ' ' + I18N.t('profile.following')]),
          el('span', {
            class: 'stat-btn', title: I18N.t('people.followersTitle'),
            onclick: function () { openPeopleModal('followers', pk); }
          }, [el('b', { 'data-stat': 'followers', text: cachedCountText(pk, 'followers') }), ' ' + I18N.t('profile.followers')]),
          el('span', {
            class: 'archive-link', title: I18N.t('archive.entryHint'),
            onclick: function () { goHash('#/archive/' + pk); }
          }, [svgIcon('i-history', 'ic'), I18N.t('archive.entry')])
        ])
      ])
    ]);
    head.innerHTML = '';
    head.appendChild(backBtn());
    head.appendChild(el('span', { class: 'title', text: I18N.t('view.profile') }));
    /* stash profile card: rendered at top of feed */
    var feedEl = $('feed');
    var existing = feedEl.querySelector('.profile-head');
    if (existing) existing.remove();
    if (feedEl.firstChild) feedEl.insertBefore(holder, feedEl.firstChild);
    else feedEl.appendChild(holder);
  }

  function updateProfileHead(pk) {
    if (state.route.view === 'profile' && state.route.pubkey === pk) {
      var feedEl = $('feed');
      var existing = feedEl.querySelector('.profile-head');
      if (existing) existing.remove();
      renderProfileHead(pk);
    }
  }

  function backBtn() {
    var b = el('button', { class: 'back-btn', 'aria-label': 'back' }, [svgIcon('i-back')]);
    b.addEventListener('click', function () {
      if (history.length > 1) history.back();
      else location.hash = '#/home';
    });
    return b;
  }

  /* ================= people list (followers / following) ================= */

  var people = {
    open: false, mode: null, pk: null,
    rows: new Map(),   /* pubkey -> follow ts (followers) | null (following: p-tag order) */
    done: false, eosed: 0,
    subIds: [], timer: null
  };
  var profileCounts = {}; /* pk -> { following, followers } — survives head rebuilds (session-only) */

  function cachedCountText(pk, kind) {
    var c = profileCounts[pk];
    if (!c || c[kind] == null) return '…';
    return kind === 'followers'
      ? I18N.t('profile.approx') + fmtCount(c[kind]) + (c[kind] >= 400 ? '+' : '')
      : fmtCount(c[kind]);
  }

  function setStatCount(pk, kind, n) {
    if (!profileCounts[pk]) profileCounts[pk] = {};
    profileCounts[pk][kind] = n;
    if (state.route.view !== 'profile' || state.route.pubkey !== pk) return;
    var span = document.querySelector('.profile-stats [data-stat="' + kind + '"]');
    if (span) span.textContent = cachedCountText(pk, kind);
  }

  function initPeopleModal() {
    $('people-close').addEventListener('click', closePeopleModal);
    $('people-modal').addEventListener('click', function (e) { if (e.target === this) closePeopleModal(); });
  }

  function closePeopleModal() {
    people.open = false;
    people.subIds.forEach(function (id) { pool.unsub(id); });
    people.subIds = [];
    people.eosed = 0;
    clearTimeout(people.timer);
    people.rows = new Map();
    $('people-modal').hidden = true;
  }

  function openPeopleModal(mode, pk) {
    closePeopleModal();
    people.open = true;
    people.mode = mode;
    people.pk = pk;
    people.done = false;
    var key = mode === 'followers' ? 'people.followersTitle' : 'people.followingTitle';
    var titleEl = $('people-title');
    titleEl.setAttribute('data-i18n', key);
    titleEl.textContent = I18N.t(key);
    renderPeopleList();
    $('people-modal').hidden = false;
    /* safety net: silent relays would leave "loading" up forever */
    people.timer = setTimeout(function () {
      people.done = true;
      renderPeopleList();
    }, 7500);
    if (mode === 'followers') {
      /* everyone whose kind 3 contact list includes pk (latest event per author) */
      people.subIds.push(pool.sub([{ kinds: [3], '#p': [pk], limit: 400 }], {
        relays: ALL_RELAYS, timeoutMs: 7000,
        onevent: function (ev) {
          if (state.muted.has(ev.pubkey)) return;
          var prev = people.rows.get(ev.pubkey);
          if (prev != null && prev >= ev.created_at) return;
          people.rows.set(ev.pubkey, ev.created_at);
          fetchProfiles([ev.pubkey]);
          renderPeopleList();
        },
        oneose: function () { people.eosed++; }
      }));
    } else {
      /* pk's own contact list: latest kind 3 wins, p-tag order preserved */
      var best = 0;
      people.subIds.push(pool.sub([{ kinds: [3], authors: [pk], limit: 5 }], {
        relays: ALL_RELAYS, timeoutMs: 7000,
        onevent: function (ev) {
          if (ev.created_at <= best) return;
          best = ev.created_at;
          people.rows = new Map();
          (ev.tags || []).forEach(function (t) {
            if (t[0] !== 'p' || !t[1] || !/^[0-9a-f]{64}$/.test(t[1])) return;
            if (state.muted.has(t[1]) || people.rows.has(t[1])) return;
            people.rows.set(t[1], null);
          });
          fetchProfiles(Array.from(people.rows.keys()));
          renderPeopleList();
        },
        oneose: function () { people.eosed++; }
      }));
    }
  }

  function renderPeopleList() {
    if (!people.open) return;
    var listEl = $('people-list');
    var st = listEl.scrollTop;
    listEl.innerHTML = '';
    var entries = Array.from(people.rows.entries());
    if (people.mode === 'followers') {
      entries.sort(function (a, b) { return (b[1] || 0) - (a[1] || 0); }); /* newest follow first */
    }
    $('people-count').textContent = entries.length
      ? '· ' + fmtCount(entries.length) + (entries.length >= 400 ? '+' : '')
      : '';
    if (!entries.length) {
      if (people.done || people.eosed >= ALL_RELAYS.length) {
        listEl.appendChild(el('p', { class: 'people-empty', text: I18N.t('people.empty') }));
      } else {
        listEl.appendChild(el('div', { class: 'people-loading' }, [
          el('span', { class: 'spinner' }),
          el('span', { text: I18N.t('people.loading') })
        ]));
      }
      return;
    }
    entries.forEach(function (pair) { listEl.appendChild(peopleRow(pair[0], pair[1])); });
    listEl.scrollTop = st;
  }

  function peopleRow(pk, ts) {
    var p = getProfile(pk);
    var npub = Nostr.npubFromPubkey(pk) || pk;
    return el('a', { class: 'people-row', href: '#/p/' + pk }, [
      peopleAvatar(pk),
      el('div', { class: 'people-who' }, [
        el('div', { class: 'people-name' }, [
          el('bdi', { text: profileName(p) || shortNpub(pk) }),
          pk === state.me ? el('span', { class: 'people-you', text: I18N.t('people.you') }) : null
        ]),
        el('div', { class: 'people-npub', title: npub, text: p && p.nip05 ? p.nip05 : shortNpub(pk) })
      ]),
      pk !== state.me ? followBtn(pk, true) : null,
      el('button', {
        class: 'people-more', 'aria-label': 'more',
        onclick: function (e) { e.preventDefault(); e.stopPropagation(); openUserMenu(pk, e.currentTarget); }
      }, [svgIcon('i-more')]),
      ts ? el('span', {
        class: 'people-time', 'data-ts': ts,
        title: new Date(ts * 1000).toLocaleString(), text: timeAgo(ts)
      }) : null
    ]);
  }

  function peopleAvatar(pk) {
    var p = getProfile(pk);
    var holder = el('div', { class: 'avatar-col' });
    if (p && p.picture) {
      var img = el('img', { class: 'avatar', alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.onerror = function () {
        img.remove();
        holder.appendChild(peopleAvatarFallback(pk));
      };
      img.src = p.picture;
      holder.appendChild(img);
    } else {
      holder.appendChild(peopleAvatarFallback(pk));
    }
    return holder;
  }

  function peopleAvatarFallback(pk) {
    var p = getProfile(pk);
    var hue = parseInt(pk.slice(0, 4), 16) % 360;
    return el('div', {
      class: 'avatar-fallback',
      style: 'background:hsl(' + hue + ',52%,44%)'
    }, [((profileName(p) || shortNpub(pk))[0] || '?').toUpperCase()]);
  }

  /* ---- follow / unfollow (kind 3 contact list) ---- */
  var myContacts = { tags: [], following: new Set(), ts: 0 }; /* latest kind 3 of state.me */

  function isFollowing(pk) { return myContacts.following.has(pk); }

  function applyMyContacts(tags, ts) {
    myContacts.tags = tags || [];
    myContacts.ts = ts || 0;
    myContacts.following = new Set();
    myContacts.tags.forEach(function (t) {
      if (t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1] || '')) myContacts.following.add(t[1]);
    });
  }

  function loadMyContacts() {
    if (!state.me) return;
    var best = myContacts.ts;
    pool.sub([{ kinds: [3], authors: [state.me], limit: 5 }], {
      relays: syncRelays(), timeoutMs: 8000,
      onevent: function (ev) {
        if (ev.created_at <= best) return;
        best = ev.created_at;
        applyMyContacts(ev.tags || [], ev.created_at);
        if (people.open) renderPeopleList();
        if (state.route.view === 'profile') updateProfileHead(state.route.pubkey);
        if (state.route.view === 'notifications') renderNotificationsList(); /* mutual chips need my contact list */
      }
    });
  }

  function toggleFollow(pk) {
    if (!state.me || !getSigner()) { join(); return; }
    var signer = getSigner();
    var following = isFollowing(pk);
    var tags = [];
    (myContacts.tags || []).forEach(function (t) {
      if (!(t[0] === 'p' && t[1] === pk)) tags.push(t);
    });
    if (!following) tags.push(['p', pk]);
    signer.signEvent({
      kind: 3,
      content: '',
      created_at: Math.floor(Date.now() / 1000),
      tags: tags,
      pubkey: state.me
    }).then(function (signed) {
      pool.publish(signed);
      applyMyContacts(tags, signed.created_at);
      if (people.open) renderPeopleList();
      if (state.route.view === 'profile') updateProfileHead(state.route.pubkey);
      toast(following ? I18N.t('follow.removed') : I18N.t('follow.done'));
    }).catch(function (e) {
      console.error(e);
      toast(I18N.t('follow.failed'));
    });
  }

  function followBtn(pk, mini) {
    var following = isFollowing(pk);
    return el('button', {
      class: 'btn follow-btn' + (following ? ' on' : '') + (mini ? ' mini' : ''),
      onclick: function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggleFollow(pk);
      }
    }, [
      following ? svgIcon('i-check') : svgIcon('i-user'),
      el('span', { text: following ? I18N.t('follow.following') : I18N.t('follow.do') })
    ]);
  }

  /* ================= private DMs (NIP-44 + NIP-17/59 gift wrap) ================= */

  function myPrivBytes() {
    return state.nsec ? NostrSigner.privFromNsec(state.nsec) : null;
  }
  function walletNip44() {
    var w = (window.nostr && window.nostr.nip44) || null;
    return (w && typeof w.encrypt === 'function' && typeof w.decrypt === 'function') ? w : null;
  }
  /* DMs need E2EE capability: a wallet nip44 extension or a site-local nsec */
  function canDm() {
    return !!(state.me && (walletNip44() || myPrivBytes()));
  }

  var dm = {
    convos: lsGet('dms', {}),    /* peer -> { msgs: [{id, mine, ts, text}], last } */
    seen: lsGet('dmSeen', {}),  /* peer -> last seen ts */
    seenIds: new Set(),         /* wrap event ids processed this session */
    relayAnnounced: false
  };
  function dmSave() {
    lsSet('dms', dm.convos);
    lsSet('dmSeen', dm.seen);
  }

  function initNip59() {
    NIP59.init({
      pubkey: function () { return state.me; },
      encryptTo: function (pub, text) {
        var w = walletNip44();
        if (w) return w.encrypt(pub, text);
        var priv = myPrivBytes();
        if (!priv) return Promise.reject(new Error('no signing key'));
        return NIP44.getConversationKey(priv, pub).then(function (ck) { return NIP44.encrypt(text, ck); });
      },
      decryptFrom: function (pub, payload) {
        var w = walletNip44();
        if (w) return w.decrypt(pub, payload);
        var priv = myPrivBytes();
        if (!priv) return Promise.reject(new Error('no signing key'));
        return NIP44.getConversationKey(priv, pub).then(function (ck) { return NIP44.decrypt(payload, ck); });
      },
      sign: function (t) {
        var s = getSigner();
        if (!s) return Promise.reject(new Error('no signer'));
        t.pubkey = state.me;
        return s.signEvent(t);
      }
    });
  }

  function addDmMsg(peer, msg) {
    var c = dm.convos[peer] || { msgs: [], last: 0 };
    var i;
    for (i = 0; i < c.msgs.length; i++) if (c.msgs[i].id === msg.id) return;
    c.msgs.push(msg);
    c.msgs.sort(function (a, b) { return a.ts - b.ts; });
    if (c.msgs.length > 300) c.msgs = c.msgs.slice(-300);
    c.last = c.msgs[c.msgs.length - 1].ts;
    dm.convos[peer] = c;
    dmSave();
  }

  function dmUnreadCount() {
    var n = 0;
    Object.keys(dm.convos).forEach(function (peer) {
      var seenTs = dm.seen[peer] || 0;
      dm.convos[peer].msgs.forEach(function (m) {
        if (!m.mine && m.ts > seenTs) n++;
      });
    });
    return n;
  }

  function renderDmBadge() {
    var btn = $('dm-btn'), badge = $('dm-badge');
    if (!btn || !badge) return;
    var bb = $('bn-dm'), bbBadge = $('bn-dm-badge');
    if (!state.me || !canDm()) {
      btn.hidden = true; badge.hidden = true;
      if (bb) bb.hidden = true;
      if (bbBadge) bbBadge.hidden = true;
      return;
    }
    btn.hidden = false;
    if (bb) bb.hidden = false;
    var n = dmUnreadCount();
    var txt = n > 99 ? '99+' : String(n);
    badge.textContent = txt;
    badge.hidden = !(n > 0);
    if (bbBadge) { bbBadge.textContent = txt; bbBadge.hidden = !(n > 0); }
  }

  function markDmSeen(peer) {
    if (!dm.convos[peer]) return;
    dm.seen[peer] = Math.floor(Date.now() / 1000);
    dmSave();
    renderDmBadge();
  }

  /* every kind 1059 gift wrap addressed to me flows through here
     (persistent notif sub + the one-shot history refetch on DM views) */
  function handleGiftWrap(ev) {
    if (!state.me || !canDm()) return;
    if (dm.seenIds.has(ev.id)) return;
    dm.seenIds.add(ev.id);
    NIP59.unwrap(ev).then(function (rum) {
      var pts = (rum.tags || []).filter(function (t) { return t[0] === 'p' && t[1]; })
        .map(function (t) { return t[1]; });
      if (rum.kind === 14 && rum.pubkey === state.me && pts.length) {
        /* my own copy of a message I sent: restores outgoing history on a new
           device (the seal inside carries my signature, so it cannot be forged) */
        addDmMsg(pts[0], { id: rum.id, mine: true, ts: rum.created_at, text: rum.content || '' });
        if (state.route.view === 'dmthread' && state.route.pk === pts[0]) renderDMThread();
        else if (state.route.view === 'dm') renderDMList();
      } else if (rum.kind === 14 && pts.indexOf(state.me) >= 0) {
        var peer = rum.pubkey;
        fetchProfiles([peer]);
        addDmMsg(peer, { id: rum.id, mine: false, ts: rum.created_at, text: rum.content || '' });
        var onThread = state.route.view === 'dmthread' && state.route.pk === peer;
        if (onThread) markDmSeen(peer);
        else if (rum.created_at >= Math.floor(Date.now() / 1000) - 90) {
          var p = getProfile(peer);
          toast('🔔 ' + (profileName(p) || shortNpub(peer)) + I18N.t('dm.newToast'));
        }
        renderDmBadge();
        if (state.route.view === 'dm') renderDMList();
        else if (onThread) renderDMThread();
      } else if (rum.kind === 10101) {
        handleGroupManifest(rum);
      } else if (rum.kind === 10102) {
        handleGroupKeyDist(rum);
      } else if (rum.kind === 10103) {
        handleGroupMessage(rum);
      }
    }).catch(function () { /* not decryptable by me / invalid — ignore */ });
  }

  /* announce my DM inbox relays (kind 10050, NIP-17) once per session */
  function ensureDmRelayAnnounce() {
    if (dm.relayAnnounced || !state.me || !getSigner()) return;
    dm.relayAnnounced = true;
    getSigner().signEvent({
      kind: 10050, content: '', created_at: Math.floor(Date.now() / 1000),
      tags: syncRelays().map(function (r) { return ['relay', r]; }),
      pubkey: state.me
    }).then(function (signed) { pool.publish(signed); }).catch(function () { /* ignore */ });
  }

  function sendDM(peerPk, text) {
    if (!peerPk || peerPk === state.me) return Promise.reject(new Error('bad peer'));
    if (!canDm() || !getSigner()) { toast(I18N.t('dm.needKey')); return Promise.reject(new Error('no key')); }
    ensureDmRelayAnnounce();
    return NIP59.rumor({ kind: 14, content: text, tags: [['p', peerPk]] }).then(function (rumor) {
      return Promise.all([NIP59.sealAndWrap(rumor, peerPk), NIP59.sealAndWrap(rumor, state.me)])
        .then(function (wraps) {
          pool.publish(wraps[0]); /* to the peer */
          sendWrapToPeerInbox(peerPk, wraps[0]); /* NIP-17: also the peer's own inbox relays */
          pool.publish(wraps[1]); /* my own copy for history sync */
          addDmMsg(peerPk, { id: rumor.id, mine: true, ts: rumor.created_at, text: text });
          return true;
        });
    });
  }

  /* recent wraps addressed to me (DM history + group sync), fetched on DM views */
  function fetchDmHistory() {
    if (!state.me || !canDm()) return;
    pool.sub([{ kinds: [1059], '#p': [state.me], since: Math.floor(Date.now() / 1000) - 14 * 86400, limit: 200 }], {
      relays: syncRelays(), timeoutMs: 6000,
      onevent: handleGiftWrap
    });
  }

  function startDmView(f, seq) {
    setStatus('connecting');
    setTimeout(function () {
      if (seq !== state.viewSeq) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      renderDMList();
      fetchDmHistory();
      setStatus('live');
    }, 30);
  }

  function startDmThreadView(f, seq, pk) {
    setStatus('connecting');
    setTimeout(function () {
      if (seq !== state.viewSeq || state.route.pk !== pk) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      renderDMThread();
      markDmSeen(pk);
      fetchDmHistory();
      setStatus('live');
    }, 30);
  }

  function renderDMList() {
    if (state.route.view !== 'dm') return;
    var feedEl = $('feed');
    feedEl.innerHTML = '';
    feedEl.classList.remove('grid-mode');
    var box = el('div', { class: 'dm-page' });
    var peers = Object.keys(dm.convos).sort(function (a, b) {
 return (dm.convos[b].last || 0) - (dm.convos[a].last || 0);
    });
    fetchProfiles(peers);
    var gids = Object.keys(groups.list).sort(function (a, b) {
      return (groups.list[b].last || 0) - (groups.list[a].last || 0);
    });
    if (!peers.length && !gids.length) {
      box.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-mail'),
        el('p', { text: I18N.t('dm.empty') })
      ]));
    }
    if (peers.length) {
      box.appendChild(el('div', { class: 'dm-section-title', text: I18N.t('dm.dmTitle') }));
      peers.forEach(function (peer) { box.appendChild(dmRow(peer)); });
    }
    if (gids.length) {
      box.appendChild(el('div', { class: 'dm-section-title', text: I18N.t('group.listTitle') }));
      gids.forEach(function (gid) { var r = groupRow(gid); if (r) box.appendChild(r); });
    }
    if (canDm()) {
      var nb = el('button', { class: 'btn dm-new-group' }, [
        svgIcon('i-group'),
        el('span', { text: I18N.t('group.create') })
      ]);
      nb.addEventListener('click', function () { openGroupModal(); });
      box.appendChild(nb);
    } else {
      box.appendChild(el('p', { class: 'modal-note dm-note', text: I18N.t('dm.needKey') }));
    }
    feedEl.appendChild(box);
  }

  function dmRow(peer) {
    var c = dm.convos[peer];
    var last = c.msgs[c.msgs.length - 1] || {};
    var p = getProfile(peer);
    var seenTs = dm.seen[peer] || 0;
    var unread = c.msgs.filter(function (m) { return !m.mine && m.ts > seenTs; }).length;
    return el('a', { class: 'dm-row', href: '#/dm/' + peer }, [
      peopleAvatar(peer),
      el('div', { class: 'dm-main' }, [
        el('div', { class: 'dm-line' }, [
          el('bdi', { class: 'dm-name', text: profileName(p) || shortNpub(peer) }),
          unread ? el('span', { class: 'dm-unread', text: unread > 99 ? '99+' : String(unread) }) : null
        ]),
        el('div', { class: 'dm-preview', text: last.text || '' })
      ]),
      last.ts ? el('span', {
        class: 'dm-time', 'data-ts': last.ts,
        title: new Date(last.ts * 1000).toLocaleString(), text: timeAgo(last.ts)
      }) : null
    ]);
  }

  function renderDMThread() {
    if (state.route.view !== 'dmthread') return;
    var pk = state.route.pk;
    var feedEl = $('feed');
    var prevTa = feedEl.querySelector('.dm-input');
    var savedText = prevTa ? prevTa.value : '';
    var hadFocus = prevTa && document.activeElement === prevTa;
    feedEl.innerHTML = '';
    feedEl.classList.remove('grid-mode');
    var p = getProfile(pk);
    var box = el('div', { class: 'dm-page' });
    box.appendChild(el('div', { class: 'dm-head' }, [
      peopleAvatar(pk),
      el('a', { class: 'dm-peer', href: '#/p/' + pk }, [
        el('bdi', { class: 'dm-name', text: profileName(p) || shortNpub(pk) }),
        el('span', { class: 'dm-sub', text: p && p.nip05 ? p.nip05 : shortNpub(pk) })
      ]),
      el('button', {
        class: 'people-more', 'aria-label': 'more',
        onclick: function (e) { openUserMenu(pk, e.currentTarget); }
      }, [svgIcon('i-more')])
    ]));
    var c = dm.convos[pk];
    var thread = el('ol', { class: 'dm-thread' });
    if (!c || !c.msgs.length) {
      thread.appendChild(el('li', { class: 'dm-none', text: I18N.t('dm.noMsgs') }));
    } else {
      c.msgs.forEach(function (m) {
        thread.appendChild(el('li', {
          class: 'dm-msg' + (m.mine ? ' mine' : ''),
          title: new Date((m.ts || 0) * 1000).toLocaleString()
        }, [el('div', { class: 'dm-bubble', text: m.text || '' })]));
      });
    }
    box.appendChild(thread);
    if (canDm() && getSigner()) {
      box.appendChild(dmComposer(function (text) { return sendDM(pk, text); }));
    } else {
      box.appendChild(el('p', { class: 'modal-note dm-note', text: I18N.t('dm.needKey') }));
    }
    feedEl.appendChild(box);
    if (savedText) {
      var ta2 = box.querySelector('.dm-input');
      if (ta2) { ta2.value = savedText; if (hadFocus) ta2.focus(); }
    }
    thread.scrollTop = thread.scrollHeight;
  }

  function dmComposer(onSend) {
    var ta = el('textarea', {
      class: 'dm-input', rows: '2', maxlength: '2000', placeholder: I18N.t('dm.placeholder')
    });
    var send = el('button', { class: 'btn primary', text: I18N.t('dm.send') });
    var sending = false;
    send.addEventListener('click', function () {
      if (sending) return;
      var text = ta.value.trim();
      if (!text) return;
      sending = true;
      send.disabled = true;
      onSend(text).then(function () {
        ta.value = '';
        toast(I18N.t('dm.sent'));
        if (state.route.view === 'dmthread') { renderDMThread(); markDmSeen(state.route.pk); }
        else if (state.route.view === 'group') renderGroupChat();
      }).catch(function () {
        toast(I18N.t('dm.failed'));
      }).then(function () {
        sending = false;
        send.disabled = false;
      });
    });
    return el('div', { class: 'dm-composer' }, [ta, send]);
  }

  function initDm() {
    $('dm-btn').addEventListener('click', function () { goHash('#/dm'); });
    renderDmBadge();
  }

  /* ================= nsec password backup (Stick §5.4 style) — kind 30078 ================= */

  var PBKDF_ITER = 600000;

  function b64eU8(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function b64dU8(str) {
    var s = atob(str);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  /* double derivation (slows offline brute force): K1 = PBKDF2(pw, salt1), K2 = PBKDF2(K1, salt2) */
  function backupKey(pw, salt1B64, salt2B64) {
    return crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits'])
      .then(function (k1) {
        return crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: b64dU8(salt1B64), iterations: PBKDF_ITER }, k1, 256);
      })
      .then(function (raw1) {
        return crypto.subtle.importKey('raw', raw1, 'PBKDF2', false, ['deriveBits']);
      })
      .then(function (k2) {
        return crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: b64dU8(salt2B64), iterations: PBKDF_ITER }, k2, 256);
      })
      .then(function (raw2) { return new Uint8Array(raw2); });
  }

  function aesGcmEncrypt(aesKeyBytes, plaintext, aad) {
    var iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    return crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['encrypt'])
      .then(function (k) {
        return crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: iv, additionalData: new TextEncoder().encode(aad) },
          k, new TextEncoder().encode(plaintext));
      })
      .then(function (ct) {
        return { iv: b64eU8(iv), ct: b64eU8(new Uint8Array(ct)) };
      });
  }
  function aesGcmDecrypt(aesKeyBytes, ivB64, ctB64, aad) {
    return crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['decrypt'])
      .then(function (k) {
        return crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: b64dU8(ivB64), additionalData: new TextEncoder().encode(aad) },
          k, b64dU8(ctB64));
      })
      .then(function (pt) { return new TextDecoder().decode(new Uint8Array(pt)); });
  }

  function openBackupModal() {
    if (!state.nsec) { toast(I18N.t('backup.noKey')); return; }
    $('backup-pw').value = '';
    $('backup-pw2').value = '';
    $('backup-status').textContent = '';
    $('backup-modal').hidden = false;
  }
  function openRestoreModal() {
    $('restore-npub').value = '';
    $('restore-pw').value = '';
    $('restore-status').textContent = '';
    $('restore-modal').hidden = false;
  }

  function doNsecBackup() {
    if (!state.nsec) { toast(I18N.t('backup.noKey')); return; }
    var pw = $('backup-pw').value;
    var pw2 = $('backup-pw2').value;
    if (!pw || pw.length < 8) { toast(I18N.t('backup.shortPw')); return; }
    if (pw !== pw2) { toast(I18N.t('backup.mismatch')); return; }
    var s1 = new Uint8Array(16), s2 = new Uint8Array(16);
    crypto.getRandomValues(s1);
    crypto.getRandomValues(s2);
    var btn = $('backup-save');
    btn.disabled = true;
    $('backup-status').textContent = I18N.t('backup.working');
    backupKey(pw, b64eU8(s1), b64eU8(s2)).then(function (key) {
      return aesGcmEncrypt(key, state.nsec, 'nsec-backup-v1');
    }).then(function (r) {
      var content = JSON.stringify({
        v: 1, kdf: 'pbkdf2-sha256', iter: PBKDF_ITER,
        salt1: b64eU8(s1), salt2: b64eU8(s2), iv: r.iv, ct: r.ct
      });
      var t = {
        kind: 30078, content: content, created_at: Math.floor(Date.now() / 1000),
        tags: [['d', 'nsec-backup-v1']], pubkey: state.me
      };
      return getSigner().signEvent(t).then(function (signed) {
        pool.publish(signed);
        /* offline file copy */
        var blob = new Blob([content], { type: 'application/json' });
        var url = URL.createObjectURL(blob);
        var a = el('a', { href: url, download: 'nostalgic-nsec-backup.json' });
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
        return true;
      });
    }).then(function () {
      toast(I18N.t('backup.saved'));
      $('backup-modal').hidden = true;
    }).catch(function () {
      toast(I18N.t('backup.failed'));
    }).then(function () {
      btn.disabled = false;
      $('backup-status').textContent = '';
    });
  }

  function doNsecRestore() {
    var pk = directPubkey($('restore-npub').value.trim());
    var pw = $('restore-pw').value;
    if (!pk) { toast(I18N.t('join.invalidNpub')); return; }
    if (!pw) { toast(I18N.t('backup.needPw')); return; }
    var btn = $('restore-go');
    btn.disabled = true;
    $('restore-status').textContent = I18N.t('backup.searching');
    var best = null, eosed = 0, done = false;
    function finish() {
      if (done) return;
      done = true;
      btn.disabled = false;
      $('restore-status').textContent = '';
      if (!best) { toast(I18N.t('backup.notFound')); return; }
      var payload;
      try { payload = JSON.parse(best.content); } catch (e) { payload = null; }
      if (!payload || payload.v !== 1 || payload.kdf !== 'pbkdf2-sha256') {
        toast(I18N.t('backup.failed'));
        return;
      }
      backupKey(pw, payload.salt1, payload.salt2).then(function (key) {
        return aesGcmDecrypt(key, payload.iv, payload.ct, 'nsec-backup-v1');
      }).then(function (nsec) {
        var priv = NostrSigner.privFromNsec(nsec);
        var pk2 = priv ? NostrSigner.pubkeyFromPriv(priv) : null;
        if (!pk2 || pk2 !== pk) throw new Error('key mismatch');
        completeJoin(pk, nsec);
        $('restore-modal').hidden = true;
        $('join-modal').hidden = true;
        toast(I18N.t('backup.restored'));
      }).catch(function () {
        toast(I18N.t('backup.wrongPw'));
      });
    }
    var bkRelays = syncRelays();
    pool.sub([{ kinds: [30078], authors: [pk], '#d': ['nsec-backup-v1'], limit: 5 }], {
      relays: bkRelays, timeoutMs: 6000,
      onevent: function (ev) { if (!best || ev.created_at > best.created_at) best = ev; },
      oneose: function () { eosed++; if (eosed >= bkRelays.length) finish(); }
    });
    setTimeout(finish, 7000);
  }

  function initBackupModal() {
    $('backup-close').addEventListener('click', function () { $('backup-modal').hidden = true; });
    $('backup-modal').addEventListener('click', function (e) { if (e.target === this) $('backup-modal').hidden = true; });
    $('backup-save').addEventListener('click', doNsecBackup);
    $('restore-close').addEventListener('click', function () { $('restore-modal').hidden = true; });
    $('restore-modal').addEventListener('click', function (e) { if (e.target === this) $('restore-modal').hidden = true; });
    $('restore-go').addEventListener('click', doNsecRestore);
  }

  /* ================= E2EE groups (Stick-style sender keys over gift wraps) =================
     rumor kinds (inside kind 13 seals / kind 1059 wraps — never public):
       10101 manifest {id, name, members, version}   tags [g, v]
       10102 sender chain key {k}                     tags [g, v]
       10103 message {iv, ct}                         tags [g, v, seq]
     message key mk = HMAC-SHA256(chainKey, 'msg' || u32be(seq)); AES-256-GCM with
     AAD = groupId|version|sender|seq. A version bump = rotation: everyone re-keys,
     older sender keys freeze (one-version grace). */

  var groups = { list: lsGet('groups', {}) };
  var groupSeen = lsGet('groupSeen', {});
  var GROUP_KIND = { manifest: 10101, keydist: 10102, message: 10103 };

  function groupSave() { lsSet('groups', groups.list); }
  function groupSeenSave() { lsSet('groupSeen', groupSeen); }

  function randomHex(nBytes) {
    var b = new Uint8Array(nBytes);
    crypto.getRandomValues(b);
    var s = '';
    var i;
    for (i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  }
  function bytesToHex(b) {
    var s = '';
    var i;
    for (i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  }
  function hexToBytes(h) {
    var out = new Uint8Array(h.length / 2);
    var i;
    for (i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function hmacSha256Raw(keyBytes, msgBytes) {
    return crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      .then(function (k) { return crypto.subtle.sign('HMAC', k, msgBytes); })
      .then(function (buf) { return new Uint8Array(buf); });
  }

  function groupMsgKey(chainKeyHex, seq) {
    var pre = new TextEncoder().encode('msg');
    var info = new Uint8Array(pre.length + 4);
    info.set(pre, 0);
    info[info.length - 4] = (seq >>> 24) & 255;
    info[info.length - 3] = (seq >>> 16) & 255;
    info[info.length - 2] = (seq >>> 8) & 255;
    info[info.length - 1] = seq & 255;
    return hmacSha256Raw(hexToBytes(chainKeyHex), info);
  }

  function publishRumorTo(rumorEv, pks) {
    var targets = (pks || []).filter(function (pk) { return pk && /^[0-9a-f]{64}$/.test(pk); });
    var jobs = targets.map(function (pk) {
      return NIP59.sealAndWrap(rumorEv, pk).then(function (wrap) { pool.publish(wrap); });
    });
    return Promise.all(jobs);
  }

  function gManifestRumor(g) {
    return NIP59.rumor({
      kind: GROUP_KIND.manifest,
      content: JSON.stringify({ id: g.id, name: g.name, members: g.members, version: g.version }),
      tags: [['g', g.id], ['v', String(g.version)]]
    });
  }
  function gKeyDistRumor(gid, version, keyHex) {
    return NIP59.rumor({
      kind: GROUP_KIND.keydist,
      content: JSON.stringify({ k: keyHex }),
      tags: [['g', gid], ['v', String(version)]]
    });
  }

  function createGroup(name, memberPks) {
    var gid = randomHex(16);
    var members = Array.from(new Set([state.me].concat(memberPks)));
    var g = {
      id: gid, name: name || 'group', version: 1, members: members,
      created: Math.floor(Date.now() / 1000), last: 0,
      msgs: [], myKeys: {}, senderKeys: {}, frozenBelow: 0
    };
    groups.list[gid] = g;
    var myKey = randomHex(32);
    g.myKeys[1] = { k: myKey, counter: 0 };
    groupSave();
    ensureDmRelayAnnounce();
    return gManifestRumor(g).then(function (man) {
      return publishRumorTo(man, g.members);
    }).then(function () {
      return gKeyDistRumor(gid, 1, myKey);
    }).then(function (kd) {
      /* my sender key goes to the other members (mine stays local) */
      return publishRumorTo(kd, g.members.filter(function (pk) { return pk !== state.me; }));
    }).then(function () { return g; });
  }

  function rotateGroup(gid, name, memberPks) {
    var g = groups.list[gid];
    if (!g) return Promise.reject(new Error('no group'));
    var members = Array.from(new Set([state.me].concat(memberPks || [])));
    if (members.length < 2) { toast(I18N.t('group.needMembers')); return Promise.reject(new Error('members')); }
    g.version += 1;
    if (name) g.name = name;
    g.members = members;
    g.frozenBelow = Math.max(g.frozenBelow, g.version - 1);
    var myKey = randomHex(32);
    g.myKeys[g.version] = { k: myKey, counter: 0 };
    groupSave();
    return gManifestRumor(g).then(function (man) {
      return publishRumorTo(man, g.members);
    }).then(function () {
      return gKeyDistRumor(g.id, g.version, myKey);
    }).then(function (kd) {
      return publishRumorTo(kd, g.members.filter(function (pk) { return pk !== state.me; }));
    }).then(function () { return g; });
  }

  function leaveGroup(gid) {
    var g = groups.list[gid];
    if (!g) return;
    var rest = g.members.filter(function (pk) { return pk !== state.me; });
    if (rest.length) {
      /* announce a manifest without me so the remaining members rotate keys */
      g.version += 1;
      g.members = rest;
      g.frozenBelow = Math.max(g.frozenBelow, g.version - 1);
      groupSave();
      gManifestRumor(g).then(function (man) {
        return publishRumorTo(man, rest);
      }).catch(function () { /* best effort */ });
    }
    delete groups.list[gid];
    delete groupSeen[gid];
    groupSave();
    groupSeenSave();
    toast(I18N.t('group.left'));
    goHash('#/dm');
  }

  function addGroupMsg(g, msg) {
    var i;
    for (i = 0; i < g.msgs.length; i++) if (g.msgs[i].id === msg.id) return;
    g.msgs.push(msg);
    g.msgs.sort(function (a, b) { return a.ts - b.ts; });
    if (g.msgs.length > 300) g.msgs = g.msgs.slice(-300);
    g.last = g.msgs[g.msgs.length - 1].ts;
    groupSave();
  }

  function handleGroupManifest(rum) {
    var m;
    try { m = JSON.parse(rum.content); } catch (e) { return; }
    if (!m || !m.id || !Array.isArray(m.members) || !m.version) return;
    var g = groups.list[m.id];
    if (!g) {
      /* new group I was invited to: create it locally (cross-device invite) */
      if (m.members.indexOf(state.me) < 0) return;
      if (m.members.indexOf(rum.pubkey) < 0) return; /* sender must be in the roster it announces */
      g = {
        id: m.id, name: m.name || 'group', version: m.version, members: m.members,
        created: rum.created_at, last: 0, msgs: [], myKeys: {}, senderKeys: {},
        frozenBelow: Math.max(0, m.version - 1)
      };
      groups.list[m.id] = g;
      var invKey = randomHex(32);
      g.myKeys[m.version] = { k: invKey, counter: 0 };
      groupSave();
      groupDrainPending(g);
      gKeyDistRumor(g.id, m.version, invKey).then(function (kd) {
        return publishRumorTo(kd, g.members.filter(function (pk) { return pk !== state.me; }));
      }).catch(function () { /* ignore */ });
      if (state.route.view === 'dm') renderDMList();
      return;
    }
    if (m.version <= g.version) return;
    if (g.members.indexOf(rum.pubkey) < 0) return; /* only a current member may rotate the roster */
    g.version = m.version;
    if (m.name) g.name = m.name;
    g.members = m.members.filter(function (pk) { return /^[0-9a-f]{64}$/.test(pk); });
    g.frozenBelow = Math.max(g.frozenBelow, m.version - 1);
    var myKey = randomHex(32);
    g.myKeys[m.version] = { k: myKey, counter: 0 };
    groupSave();
    groupDrainPending(g);
    /* auto re-key: distribute my new sender chain key at this version */
    gKeyDistRumor(g.id, m.version, myKey).then(function (kd) {
      return publishRumorTo(kd, g.members.filter(function (pk) { return pk !== state.me; }));
    }).then(function () {
      if (state.route.view === 'group' && state.route.id === g.id) renderGroupChat();
      else if (state.route.view === 'dm') renderDMList();
    }).catch(function () { /* ignore */ });
  }

  /* keydists can arrive before their manifest (async unwrap order on the relays):
     stash them per group and absorb them once the group/version is known */
  var groupPendingKeys = {};
  function groupPushPending(gid, item) {
    var arr = groupPendingKeys[gid] || [];
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].from === item.from && arr[i].v === item.v) { arr[i] = item; return; }
    }
    arr.push(item);
    groupPendingKeys[gid] = arr.slice(-40);
  }
  function groupDrainPending(g) {
    var pend = groupPendingKeys[g.id];
    if (!pend || !pend.length) return;
    var rest = pend.filter(function (it) {
      if (g.members.indexOf(it.from) >= 0) { groupStoreKey(g, it.from, it.v, it.k, it.ts); return false; }
      return true; /* keep: sender may join at a later version */
    });
    groupPendingKeys[g.id] = rest;
  }
  function groupKeyRecord(rec) {
    /* v1 storage kept plain hex strings; v2 keeps {k, ts} (rumor time) */
    return typeof rec === 'string' ? { k: rec, ts: 0 } : (rec || null);
  }
  function groupStoreKey(g, from, v, kHex, rumTs) {
    if (!g.senderKeys[from]) g.senderKeys[from] = {};
    var prev = groupKeyRecord(g.senderKeys[from][v]);
    if (prev) {
      if (prev.k === kHex) return;
      if ((prev.ts || 0) > (rumTs || 0)) return; /* wrap order is random: prefer the newer rumor */
    }
    g.senderKeys[from][v] = { k: kHex, ts: rumTs || 0 };
    groupSave();
    groupRetryLocked(g);
    if (state.route.view === 'group' && state.route.id === g.id) renderGroupChat();
  }

  /* locked messages keep their ciphertext + seq: heal them when the key arrives */
  function groupRetryLocked(g) {
    g.msgs.forEach(function (m) {
      if (m.text != null || m.mine || !m.iv || !m.ct) return;
      var chainKey = groupKeyRecord((g.senderKeys[m.from] || {})[m.v]);
      if (!chainKey) return;
      var seq = m.seq || 0;
      groupMsgKey(chainKey.k, seq).then(function (mk) {
        return aesGcmDecrypt(mk, m.iv, m.ct, g.id + '|' + m.v + '|' + m.from + '|' + seq);
      }).then(function (text) {
        m.text = text;
        m.iv = null; m.ct = null; m.seq = null;
        groupSave();
        if (state.route.view === 'group' && state.route.id === g.id) renderGroupChat();
        else if (state.route.view === 'dm') renderDMList();
      }).catch(function () { /* stays locked */ });
    });
  }

  function handleGroupKeyDist(rum) {
    if (rum.pubkey === state.me) return;
    var gt = (rum.tags || []).find(function (t) { return t[0] === 'g'; });
    var vt = (rum.tags || []).find(function (t) { return t[0] === 'v'; });
    if (!gt || !vt) return;
    var obj;
    try { obj = JSON.parse(rum.content); } catch (e) { return; }
    if (!obj || !/^[0-9a-f]{64}$/.test(obj.k || '')) return;
    var v = parseInt(vt[1], 10);
    var g = groups.list[gt[1]];
    if (!g) { groupPushPending(gt[1], { from: rum.pubkey, v: v, k: obj.k, ts: rum.created_at }); return; }
    if (g.members.indexOf(rum.pubkey) < 0) return; /* not a member: ignore */
    groupStoreKey(g, rum.pubkey, v, obj.k, rum.created_at);
  }

  function handleGroupMessage(rum) {
    var gt = (rum.tags || []).find(function (t) { return t[0] === 'g'; });
    var vt = (rum.tags || []).find(function (t) { return t[0] === 'v'; });
    var st = (rum.tags || []).find(function (t) { return t[0] === 'seq'; });
    if (!gt || !vt) return;
    var obj;
    try { obj = JSON.parse(rum.content); } catch (e) { return; }
    if (!obj || !obj.iv || !obj.ct) return;
    var g = groups.list[gt[1]];
    if (!g) return;
    var v = parseInt(vt[1], 10);
    var seq = st ? parseInt(st[1], 10) : 0;
    var sender = rum.pubkey;
    if (g.members.indexOf(sender) < 0) return; /* removed/non-member: frozen out */
    if (v < g.frozenBelow) return; /* frozen sender key (Stick-style lifecycle) */
    var chainKey = groupKeyRecord((g.senderKeys[sender] || {})[v]);
    chainKey = chainKey ? chainKey.k : null;
    if (!chainKey) {
      /* key distribution not (yet) seen: keep the ciphertext locked and refetch */
      addGroupMsg(g, { id: rum.id, from: sender, mine: false, ts: rum.created_at, text: null, v: v, seq: seq, iv: obj.iv, ct: obj.ct });
      fetchDmHistory();
      if (state.route.view === 'group' && state.route.id === g.id) renderGroupChat();
      return;
    }
    groupMsgKey(chainKey, seq).then(function (mk) {
      return aesGcmDecrypt(mk, obj.iv, obj.ct, g.id + '|' + v + '|' + sender + '|' + seq);
    }).then(function (text) {
      addGroupMsg(g, { id: rum.id, from: sender, mine: false, ts: rum.created_at, text: text, v: v });
      var viewing = state.route.view === 'group' && state.route.id === g.id;
      if (viewing) { renderGroupChat(); markGroupSeen(g.id); }
      else if (rum.created_at >= Math.floor(Date.now() / 1000) - 90) {
        var p = getProfile(sender);
        toast('🔔 ' + (profileName(p) || shortNpub(sender)) + I18N.t('group.newToast'));
      }
      if (state.route.view === 'dm') renderDMList();
    }).catch(function () { /* ignore */ });
  }

  function sendGroupMessage(gid, text) {
    var g = groups.list[gid];
    if (!g) return Promise.reject(new Error('no group'));
    if (!canDm() || !getSigner()) { toast(I18N.t('dm.needKey')); return Promise.reject(new Error('no key')); }
    var myk = g.myKeys[g.version];
    if (!myk) return Promise.reject(new Error('no chain key'));
    var seq = myk.counter++;
    groupSave();
    var rumor;
    return groupMsgKey(myk.k, seq).then(function (mk) {
      return aesGcmEncrypt(mk, text, g.id + '|' + g.version + '|' + state.me + '|' + seq);
    }).then(function (r) {
      return NIP59.rumor({
        kind: GROUP_KIND.message,
        content: JSON.stringify({ iv: r.iv, ct: r.ct }),
        tags: [['g', g.id], ['v', String(g.version)], ['seq', String(seq)]]
      });
    }).then(function (rumorEv) {
      rumor = rumorEv;
      return publishRumorTo(rumorEv, g.members.filter(function (pk) { return pk !== state.me; }));
    }).then(function () {
      addGroupMsg(g, { id: rumor.id, from: state.me, mine: true, ts: rumor.created_at, text: text, v: g.version });
      return true;
    });
  }

  function startGroupView(f, seq, gid) {
    setStatus('connecting');
    setTimeout(function () {
      if (seq !== state.viewSeq) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      renderGroupChat();
      markGroupSeen(gid);
      fetchDmHistory();
      setStatus('live');
    }, 30);
  }

  function groupAvatarEl(gid) {
    var hue = parseInt(gid.slice(0, 4), 16) % 360;
    return el('div', {
      class: 'avatar-fallback group-avatar',
      style: 'background:hsl(' + hue + ',52%,44%)'
    }, [svgIcon('i-group', 'ic')]);
  }

  function markGroupSeen(gid) {
    if (!groups.list[gid]) return;
    groupSeen[gid] = Math.floor(Date.now() / 1000);
    groupSeenSave();
  }

  function groupRow(gid) {
    var g = groups.list[gid];
    if (!g) return null;
    var seenTs = groupSeen[gid] || 0;
    var unread = g.msgs.filter(function (m) { return !m.mine && m.ts > seenTs; }).length;
    var last = g.msgs.length ? g.msgs[g.msgs.length - 1] : null;
    return el('a', { class: 'dm-row', href: '#/g/' + gid }, [
      el('div', { class: 'avatar-col' }, [groupAvatarEl(gid)]),
      el('div', { class: 'dm-main' }, [
        el('div', { class: 'dm-line' }, [
          el('bdi', { class: 'dm-name', text: g.name }),
          el('span', { class: 'dm-members', text: fmtCount(g.members.length) + I18N.t('group.members') }),
          unread ? el('span', { class: 'dm-unread', text: unread > 99 ? '99+' : String(unread) }) : null
        ]),
        el('div', { class: 'dm-preview', text: last && last.text != null ? last.text : (g.msgs.length ? I18N.t('group.locked') : '') })
      ]),
      last && last.ts ? el('span', {
        class: 'dm-time', 'data-ts': last.ts,
        title: new Date(last.ts * 1000).toLocaleString(), text: timeAgo(last.ts)
      }) : null
    ]);
  }

  function renderGroupChat() {
    if (state.route.view !== 'group') return;
    var gid = state.route.id;
    var g = groups.list[gid];
    var feedEl = $('feed');
    var prevTa = feedEl.querySelector('.dm-input');
    var savedText = prevTa ? prevTa.value : '';
    var hadFocus = prevTa && document.activeElement === prevTa;
    feedEl.innerHTML = '';
    feedEl.classList.remove('grid-mode');
    if (!g) {
      feedEl.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-group'),
        el('p', { text: I18N.t('group.none') })
      ]));
      return;
    }
    fetchProfiles(g.members);
    var box = el('div', { class: 'dm-page' });
    box.appendChild(el('div', { class: 'dm-head' }, [
      el('div', { class: 'avatar-col' }, [groupAvatarEl(gid)]),
      el('div', { class: 'dm-peer' }, [
        el('bdi', { class: 'dm-name', text: g.name }),
        el('span', { class: 'dm-sub', text: fmtCount(g.members.length) + ' ' + I18N.t('group.members') })
      ]),
      el('button', {
        class: 'people-more', 'aria-label': 'more',
        onclick: function (e) { openGroupMenu(g, e.currentTarget); }
      }, [svgIcon('i-more')])
    ]));
    var thread = el('ol', { class: 'dm-thread' });
    if (!g.msgs.length) {
      thread.appendChild(el('li', { class: 'dm-none', text: I18N.t('group.noMsgs') }));
    } else {
      g.msgs.forEach(function (m) {
        if (m.text == null) {
          thread.appendChild(el('li', { class: 'dm-msg locked' }, [
            el('div', { class: 'dm-bubble', text: I18N.t('group.locked') })
          ]));
          return;
        }
        var mine = m.mine || m.from === state.me;
        var p = getProfile(m.from);
        thread.appendChild(el('li', {
          class: 'dm-msg' + (mine ? ' mine' : ''),
          title: new Date((m.ts || 0) * 1000).toLocaleString()
        }, [
          mine ? null : el('span', { class: 'dm-from', text: profileName(p) || shortNpub(m.from) }),
          el('div', { class: 'dm-bubble', text: m.text })
        ]));
      });
    }
    box.appendChild(thread);
    if (canDm() && getSigner()) {
      box.appendChild(dmComposer(function (text) { return sendGroupMessage(gid, text); }));
    } else {
      box.appendChild(el('p', { class: 'modal-note dm-note', text: I18N.t('dm.needKey') }));
    }
    feedEl.appendChild(box);
    if (savedText) {
      var ta2 = box.querySelector('.dm-input');
      if (ta2) { ta2.value = savedText; if (hadFocus) ta2.focus(); }
    }
    thread.scrollTop = thread.scrollHeight;
  }

  function openGroupMenu(g, anchor) {
    var npubs = g.members.map(function (pk) { return Nostr.npubFromPubkey(pk) || pk; }).join('\n');
    openLayerMenu(anchor, [
      { icon: 'i-user', label: I18N.t('group.editMembers'), fn: function () { openGroupModal(g.id); } },
      { icon: 'i-copy', label: I18N.t('group.copyMembers'), fn: function () { copyText(npubs); } },
      { sep: true },
      { icon: 'i-mute', label: I18N.t('group.leaveGroup'), fn: function () { leaveGroup(g.id); }, danger: true }
    ]);
  }

  function openGroupModal(gid) {
    if (!canDm()) { toast(I18N.t('dm.needKey')); return; }
    var g = gid ? groups.list[gid] : null;
    $('group-name').value = g ? g.name : '';
    $('group-members').value = g
      ? g.members.filter(function (pk) { return pk !== state.me; })
          .map(function (pk) { return Nostr.npubFromPubkey(pk) || pk; }).join('\n')
      : '';
    $('group-modal-title').textContent = g ? I18N.t('group.editTitle') : I18N.t('group.createTitle');
    $('group-go').textContent = g ? I18N.t('group.rotate') : I18N.t('group.create');
    $('group-modal').setAttribute('data-gid', gid || '');
    $('group-modal').hidden = false;
  }

  function submitGroupModal() {
    if (!canDm()) { toast(I18N.t('dm.needKey')); return; }
    var gid = $('group-modal').getAttribute('data-gid') || '';
    var name = $('group-name').value.trim() || 'group';
    var raw = $('group-members').value.split(/[\n,;\s]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    var pks = [];
    raw.forEach(function (q) {
      var pk = directPubkey(q);
      if (pk && pk !== state.me) pks.push(pk);
    });
    pks = Array.from(new Set(pks));
    var bad = raw.filter(function (q) { return !directPubkey(q); }).length;
    if (bad > 0) { toast(I18N.t('group.badMembers')); return; }
    var btn = $('group-go');
    btn.disabled = true;
    var job = gid ? rotateGroup(gid, name, pks) : createGroup(name, pks);
    job.then(function (g2) {
      $('group-modal').hidden = true;
      toast(gid ? I18N.t('group.rotated') : I18N.t('group.created'));
      if (g2 && g2.id) goHash('#/g/' + g2.id);
    }).catch(function () { /* toast shown by callee */ })
      .then(function () { btn.disabled = false; });
  }

  function initGroupModal() {
    $('group-close').addEventListener('click', function () { $('group-modal').hidden = true; });
    $('group-modal').addEventListener('click', function (e) { if (e.target === this) $('group-modal').hidden = true; });
    $('group-go').addEventListener('click', submitGroupModal);
  }

  /* ================= friend circle (WeChat-moments style feed of follows) ================= */

  var circle = { followersCache: null, renderTimer: null };

  /* make sure my kind 3 contact list is loaded (boot already tries once) */
  function circleEnsureContacts() {
    if (myContacts.ts > 0) return Promise.resolve();
    return new Promise(function (resolve) {
      var best = null;
      pool.sub([{ kinds: [3], authors: [state.me], limit: 5 }], {
        relays: ALL_RELAYS, timeoutMs: 6000,
        onevent: function (ev) { if (!best || ev.created_at > best.created_at) best = ev; },
        oneose: function () { finish(); }
      });
      setTimeout(finish, 7000);
      function finish() {
        if (best && best.created_at > myContacts.ts) applyMyContacts(best.tags || [], best.created_at);
        resolve();
      }
    });
  }

  /* who follows me (kind 3 with #p me) — fetched fresh each mutual visit
     (same one-shot pattern as the people-modal follower list) */
  function circleFollowers() {
    return new Promise(function (resolve) {
      var map = new Map();
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        resolve(new Set(map.keys()));
      }
      pool.sub([{ kinds: [3], '#p': [state.me], limit: 400 }], {
        relays: ALL_RELAYS, timeoutMs: 7000,
        onevent: function (ev) {
          var prev = map.get(ev.pubkey);
          if (!prev || ev.created_at > prev) map.set(ev.pubkey, ev.created_at);
        },
        oneose: finish
      });
      setTimeout(finish, 7500);
    });
  }

  function circleAuthorList() {
    return circleEnsureContacts().then(function () {
      var list = Array.from(myContacts.following);
      if (state.circleMode !== 'mutual') return list;
      return circleFollowers().then(function (followers) {
        return list.filter(function (pk) { return followers.has(pk); });
      });
    });
  }

  function startCircleView(f, seq) {
    setStatus('connecting');
    setTimeout(function () {
      if (seq !== state.viewSeq) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      var feedEl = $('feed');
      feedEl.innerHTML = '';
      feedEl.classList.remove('grid-mode');
      var page = el('div', { class: 'circle-page' });
      page.appendChild(circleBar());
      if (!state.me) {
        page.appendChild(el('div', { class: 'empty' }, [
          svgIcon('i-circle'),
          el('p', { text: I18N.t('circle.joinFirst') })
        ]));
        feedEl.appendChild(page);
        setStatus('live');
        return;
      }
      page.appendChild(circleCover());
      var holder = el('div', { class: 'circle-list' });
      holder.appendChild(el('p', { class: 'circle-note', text: I18N.t('circle.loading') }));
      page.appendChild(holder);
      feedEl.appendChild(page);
      circleLoad(f, seq, holder);
    }, 30);
  }

  /* mode toggle row: following (all) <-> mutual follows only */
  function circleBar() {
    var bar = el('div', { class: 'circle-bar' });
    [['following', 'circle.modeFollowing'], ['mutual', 'circle.modeMutual']].forEach(function (pair) {
      bar.appendChild(el('button', {
        class: 'circle-mode' + (state.circleMode === pair[0] ? ' on' : ''),
        onclick: function () {
          if (state.circleMode === pair[0]) return;
          state.circleMode = pair[0];
          lsSet('circleMode', pair[0]);
          state.feeds.delete('circle');
          onRoute();
        }
      }, [el('span', { text: I18N.t(pair[1]) })]));
    });
    return bar;
  }

  /* WeChat-style cover: my banner + big avatar overlapping bottom-right */
  function circleCover() {
    var p = getProfile(state.me);
    fetchProfiles([state.me]);
    var cover = el('div', { class: 'circle-cover' });
    var banner = el('div', { class: 'circle-banner' });
    if (p && p.banner) {
      var img = el('img', { class: 'circle-banner-img', alt: '', referrerpolicy: 'no-referrer' });
      img.src = p.banner;
      img.onerror = function () { img.remove(); };
      banner.appendChild(img);
    }
    cover.appendChild(banner);
    var name = el('div', { class: 'circle-cover-name' }, [
      el('bdi', { text: profileName(p) || shortNpub(state.me) })
    ]);
    var avatar = peopleAvatar(state.me);
    avatar.classList.add('circle-cover-avatar');
    cover.appendChild(name);
    cover.appendChild(avatar);
    return cover;
  }

  function circleLoad(f, seq, holder) {
    circleAuthorList().then(function (authors) {
      if (seq !== state.viewSeq) return;
      if (!authors.length) {
        holder.innerHTML = '';
        holder.appendChild(el('div', { class: 'empty' }, [
          svgIcon('i-circle'),
          el('p', { text: I18N.t(state.circleMode === 'mutual' ? 'circle.emptyMutual' : 'circle.emptyFollowing') })
        ]));
        setStatus('live');
        return;
      }
      f.byId = new Map();
      var chunks = [];
      for (var i = 0; i < authors.length; i += 250) chunks.push(authors.slice(i, i + 250));
      var eosed = 0;
      chunks.forEach(function (chunk) {
        pool.sub([{ kinds: [1], authors: chunk, limit: Math.max(10, Math.ceil(150 / chunks.length)) }], {
          relays: ALL_RELAYS, timeoutMs: 8000,
          onevent: function (ev) {
            if (seq !== state.viewSeq) return;
            if (ev.pubkey === state.me || state.muted.has(ev.pubkey)) return;
            if (f.byId.has(ev.id)) return;
            state.cache.set(ev.id, ev);
            f.byId.set(ev.id, ev);
            fetchProfiles([ev.pubkey]);
            ensureCounts([ev.id]);
            clearTimeout(circle.renderTimer);
            circle.renderTimer = setTimeout(function () {
              if (seq === state.viewSeq) renderCircleFeed(f, holder);
            }, 350);
          },
          oneose: function () {
            eosed++;
            if (eosed >= chunks.length) {
              clearTimeout(circle.renderTimer);
              if (seq === state.viewSeq) { renderCircleFeed(f, holder); setStatus('live'); }
            }
          }
        });
      });
    }).catch(function () { setStatus('offline'); });
  }

  function renderCircleFeed(f, holder) {
    holder.innerHTML = '';
    var list = Array.from(f.byId.values()).sort(function (a, b) { return b.created_at - a.created_at; }).slice(0, 100);
    if (!list.length) {
      holder.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-circle'),
        el('p', { text: I18N.t('circle.noPosts') })
      ]));
      return;
    }
    list.forEach(function (ev) { holder.appendChild(circleCard(ev)); });
  }

  /* moments-style card: name / text / media grid / time + heart */
  function circleCard(ev) {
    var p = getProfile(ev.pubkey);
    var rc = renderContent(ev);
    var card = el('div', { class: 'circle-card', 'data-id': ev.id, 'data-author': ev.pubkey });
    var av = peopleAvatar(ev.pubkey);
    av.classList.add('circle-avatar');
    card.appendChild(av);

    var main = el('div', { class: 'circle-main' });
    var nameEl = el('a', {
      class: 'circle-name', href: '#/p/' + ev.pubkey,
      onclick: function (e) { e.stopPropagation(); }
    }, [el('bdi', { text: profileName(p) || shortNpub(ev.pubkey) })]);
    if (p && p.nip05Ok) nameEl.appendChild(svgIcon('i-verify', 'ic p-verify'));
    main.appendChild(nameEl);

    var textHolder = el('div', { class: 'circle-text' });
    if (rc && rc.body) textHolder.appendChild(rc.body);
    circleClampText(textHolder);
    main.appendChild(textHolder);

    if (rc && rc.media && rc.media.length) appendMediaGrid(main, rc.media);
    if (rc && rc.embeds && rc.embeds.length) rc.embeds.forEach(function (em) { main.appendChild(em); });

    var foot = el('div', { class: 'circle-foot' });
    foot.appendChild(el('span', {
      class: 'circle-time', 'data-ts': ev.created_at,
      title: new Date(ev.created_at * 1000).toLocaleString(), text: timeAgo(ev.created_at)
    }));
    foot.appendChild(el('button', {
      class: 'count-btn react' + (state.myReactions[ev.id] === '+' ? ' on' : ''),
      title: I18N.t('post.like'),
      onclick: function (e) { e.stopPropagation(); onHeartClick(ev); }
    }, [svgIcon('i-heart'), ' ', countSpan(ev.id, 7)]));
    main.appendChild(foot);

    card.appendChild(main);
    card.addEventListener('click', function () { goHash('#/e/' + ev.id); });
    return card;
  }

  function circleClampText(holder) {
    var text = holder.textContent || '';
    if (text.length > 420) {
      holder.classList.add('clamped');
      var more = el('button', {
        class: 'show-more', text: I18N.t('feed.showMore')
      });
      more.addEventListener('click', function (e) {
        e.stopPropagation();
        holder.classList.remove('clamped');
        more.remove();
      });
      holder.appendChild(more);
    }
  }

  /* ================= post archive by date (#/archive/<pubkey>[/<YYYY-MM-DD>]) ================= */

  function archiveParseDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!m) return null;
    var d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
    if (isNaN(d.getTime())) return null;
    return d;
  }
  function archiveFmtDate(d) {
    var mm = (d.getMonth() + 1 < 10 ? '0' : '') + (d.getMonth() + 1);
    var dd = (d.getDate() < 10 ? '0' : '') + d.getDate();
    return d.getFullYear() + '-' + mm + '-' + dd;
  }
  function archiveYearsAgo(n) {
    var d = new Date();
    d.setFullYear(d.getFullYear() - n);
    return archiveFmtDate(d);
  }

  function startArchiveView(f, seq, pk, dateStr) {
    setStatus('connecting');
    setTimeout(function () {
      if (seq !== state.viewSeq) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      var feedEl = $('feed');
      feedEl.innerHTML = '';
      feedEl.classList.remove('grid-mode');
      var page = el('div', { class: 'archive-page' });
      page.appendChild(archiveBar(pk, dateStr));
      var holder = el('div', { class: 'archive-list' });
      page.appendChild(holder);
      feedEl.appendChild(page);
      if (!dateStr) {
        holder.appendChild(el('div', { class: 'empty' }, [
          svgIcon('i-history'),
          el('p', { text: I18N.t('archive.pickHint') })
        ]));
        setStatus('live');
        return;
      }
      var day = archiveParseDate(dateStr);
      if (!day) {
        holder.appendChild(el('div', { class: 'empty' }, [
          svgIcon('i-history'),
          el('p', { text: I18N.t('archive.badDate') })
        ]));
        setStatus('live');
        return;
      }
      holder.appendChild(el('p', { class: 'circle-note', text: I18N.t('circle.loading') }));
      archiveLoad(f, seq, pk, day, holder);
    }, 30);
  }

  /* scope select: whole network vs the profile this archive was opened from
     (falls back to "my posts" when entered globally while logged in) */
  function archiveScopeSelect(pk) {
    var sel = el('select', { class: 'archive-range archive-scope', 'aria-label': I18N.t('archive.scopeLabel') });
    var opts = [['all', I18N.t('archive.scopeAll'), '']];
    if (pk && pk !== 'all') {
      var p = getProfile(pk);
      opts.push([pk, profileName(p) || shortNpub(pk), pk]);
    } else if (state.me) {
      opts.push([state.me, I18N.t('archive.scopeMe'), state.me]);
    }
    opts.forEach(function (o) {
      var op = el('option', { value: o[0], text: o[1] });
      if (o[2]) op.title = o[2];
      if (o[0] === (pk !== 'all' ? pk : 'all')) op.selected = true;
      sel.appendChild(op);
    });
    return sel;
  }

  /* date form + quick chips ("N years ago today") + range select */
  function archiveBar(pk, dateStr) {
    var bar = el('div', { class: 'archive-bar' });
    var scope = archiveScopeSelect(pk);
    var input = el('input', {
      class: 'archive-date', type: 'date',
      value: dateStr || '', max: archiveFmtDate(new Date())
    });
    var range = el('select', { class: 'archive-range', 'aria-label': I18N.t('archive.rangeLabel') });
    [['0', 'archive.rangeDay'], ['3', 'archive.range3'], ['7', 'archive.range7']].forEach(function (o) {
      range.appendChild(el('option', { value: o[0], text: I18N.t(o[1]) }));
    });
    range.value = state.route.span || '0';
    function archiveHref(dayStr) {
      return '#/archive/' + scope.value + '/' + dayStr + '/' + range.value;
    }
    var go = el('button', {
      class: 'btn primary archive-go', text: I18N.t('archive.apply'),
      onclick: function () {
        var v = input.value;
        if (!archiveParseDate(v)) { toast(I18N.t('archive.badDate')); return; }
        goHash(archiveHref(v));
      }
    });
    bar.appendChild(scope);
    bar.appendChild(input);
    bar.appendChild(range);
    bar.appendChild(go);
    var chips = el('div', { class: 'archive-chips' });
    [1, 2, 3, 5].forEach(function (n) {
      chips.appendChild(el('button', {
        class: 'archive-chip',
        onclick: function () { goHash(archiveHref(archiveYearsAgo(n))); }
      }, [el('span', { text: I18N.t(n === 1 ? 'archive.yearAgo' : 'archive.yearsAgo', { n: n }) })]));
    });
    bar.appendChild(chips);
    return bar;
  }

  function archiveLoad(f, seq, pk, day, holder) {
    /* range: 0 = that day only; n = +/- n days around it */
    var span = parseInt(state.route.span || '0', 10) || 0;
    var all = pk === 'all';
    var since, until;
    if (span > 0) {
      var lo = new Date(day.getTime() - span * 86400000);
      var hi = new Date(day.getTime() + (span + 1) * 86400000);
      since = Math.floor(lo.getTime() / 1000);
      until = Math.floor(hi.getTime() / 1000);
    } else {
      since = Math.floor(day.getTime() / 1000);
      until = since + 86400;
    }
    f.byId = new Map();
    var done = false;
    /* global mode: no authors filter — every account on the relays is in scope */
    var flt = { kinds: [1], since: since, until: until, limit: all ? 200 : 100 };
    if (!all) flt.authors = [pk];
    pool.sub([flt], {
      relays: ALL_RELAYS, timeoutMs: 8000,
      onevent: function (ev) {
        if (seq !== state.viewSeq) return;
        if (f.byId.has(ev.id)) return;
        if (all && (state.muted.has(ev.pubkey) || ev.created_at > Math.floor(Date.now() / 1000) + 300)) return;
        state.cache.set(ev.id, ev);
        f.byId.set(ev.id, ev);
        ensureCounts([ev.id]);
        renderArchiveFeed(f, holder, day, span, pk);
      },
      oneose: function () {
        if (done || seq !== state.viewSeq) return;
        done = true;
        renderArchiveFeed(f, holder, day, span, pk);
        setStatus('live');
      }
    });
    setTimeout(function () {
      if (done || seq !== state.viewSeq) return;
      done = true;
      renderArchiveFeed(f, holder, day, span, pk);
      setStatus('live');
    }, 9000);
  }

  function renderArchiveFeed(f, holder, day, span, pk) {
    holder.innerHTML = '';
    var title = I18N.t(pk === 'all' ? 'archive.rangeTitleAll' : 'archive.rangeTitle', {
      date: archiveFmtDate(day),
      span: span > 0 ? I18N.t('archive.spanSuffix', { n: span }) : ''
    });
    holder.appendChild(el('p', { class: 'archive-title', text: title }));
    var list = Array.from(f.byId.values()).sort(function (a, b) { return b.created_at - a.created_at; });
    if (!list.length) {
      holder.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-history'),
        el('p', { text: I18N.t('archive.empty') }),
        el('p', { class: 'empty-sub', text: I18N.t('archive.emptyHint') })
      ]));
      return;
    }
    var ol = el('ol', { class: 'archive-ol' });
    list.forEach(function (ev) { ol.appendChild(renderPost(ev)); });
    holder.appendChild(ol);
  }

  /* ================= notifications (reactions / replies / follows for me) ================= */

  var notifs = {
    byKey: new Map(),   /* key -> {key, pk, kind, action, icon, target, nid, ts, preview} */
    seen: new Set(lsGet('notifSeen', [])),
    followTs: lsGet('notifFollowTs', {}), /* follower pk -> created_at of their first follow we know */
    subId: null,
    liveSince: 0,
    toasted: new Set() /* keys already toasted this session — relay re-delivery or a sub
                          restart (NIP-65 relay merge) must not repeat the same toast */
  };

  function pruneFollowTs(map) {
    var keys = Object.keys(map);
    var CAP = 3000;
    if (keys.length <= CAP) return map;
    keys.sort(function (a, b) { return map[a] - map[b]; });
    keys.slice(0, keys.length - CAP).forEach(function (k) { delete map[k]; });
    return map;
  }

  function renderNotifBadge() {
    var b = $('notif-badge');
    if (!b) return;
    var unread = 0;
    notifs.byKey.forEach(function (n) { if (!notifs.seen.has(n.key)) unread++; });
    var txt = unread > 99 ? '99+' : String(unread);
    b.textContent = txt;
    b.hidden = !(unread > 0);
    var bb = $('bn-notif-badge');
    if (bb) { bb.textContent = txt; bb.hidden = !(unread > 0); }
  }

  function markNotifsSeen() {
    notifs.byKey.forEach(function (n) { notifs.seen.add(n.key); });
    lsSet('notifSeen', Array.from(notifs.seen).slice(-600));
    renderNotifBadge();
  }

  function startNotifs() {
    stopNotifs();
    if (!state.me) return;
    $('notif-btn').hidden = false;
    var bnn = $('bn-notif');
    if (bnn) bnn.hidden = false;
    notifs.liveSince = Math.floor(Date.now() / 1000) - 30;
    /* one REQ, five filters: reactions to me (kind 7), replies/mentions of me (kind 1),
       followers (kind 3), gift wraps (1059), and my own reactions since boot —
       reactions made on the phone light up here live (cross-client sync) */
    notifs.subId = pool.sub([
      { kinds: [7], '#p': [state.me], limit: 100 },
      { kinds: [1], '#p': [state.me], limit: 100 },
      { kinds: [3], '#p': [state.me], limit: 100 },
      { kinds: [1059], '#p': [state.me], limit: 50 }, /* gift wraps: encrypted DMs + groups */
      { kinds: [7], authors: [state.me], since: notifs.liveSince, limit: 200 }
    ], {
      relays: syncRelays(),
      onevent: addNotif
    });
    renderNotifBadge();
  }

  function stopNotifs() {
    if (notifs.subId) pool.unsub(notifs.subId);
    notifs.subId = null;
    notifs.byKey = new Map();
    $('notif-btn').hidden = true;
    var bnn = $('bn-notif');
    if (bnn) bnn.hidden = true;
    renderNotifBadge();
  }

  function addNotif(ev) {
    if (ev.kind === 1059) { handleGiftWrap(ev); return; } /* encrypted: unwrap in the DM module */
    if (ev.kind === 7 && state.me && ev.pubkey === state.me) { mergeMyReactionEvent(ev); return; } /* my own reaction — possibly from the phone: sync the heart, not a notification */
    if (!state.me || ev.pubkey === state.me) return;
    if (state.muted.has(ev.pubkey)) return;
    var key, action, icon, target = null, preview = null, ts = ev.created_at, wasKnown = false;
    if (ev.kind === 3) {
      key = 'f:' + ev.pubkey;
      action = 'follow';
      icon = 'i-user';
      /* a kind 3 tags everyone the author follows, so any later list edit re-matches
         the #p filter — pin the row to the first follow we know instead of bumping
         it to "now" every time the follower touches their list */
      var known = notifs.followTs[ev.pubkey];
      wasKnown = known != null;
      if (known == null || ev.created_at < known) {
        notifs.followTs[ev.pubkey] = ev.created_at;
        lsSet('notifFollowTs', pruneFollowTs(notifs.followTs));
      }
      ts = notifs.followTs[ev.pubkey];
    } else if (ev.kind === 7) {
      if (ev.content === '-') return; /* undo: skip */
      key = ev.id;
      action = 'react';
      icon = 'i-heart';
      var et7 = (ev.tags || []).find(function (t) { return t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] || ''); });
      target = et7 ? et7[1] : null;
    } else if (ev.kind === 1) {
      key = ev.id;
      var et1 = (ev.tags || []).find(function (t) { return t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] || ''); });
      action = et1 ? 'reply' : 'mention';
      icon = et1 ? 'i-reply' : 'i-compose';
      target = et1 ? et1[1] : null;
      preview = ev.content || '';
    } else return;
    var fresh = !notifs.byKey.has(key);
    notifs.byKey.set(key, {
      key: key, pk: ev.pubkey, kind: ev.kind, action: action, icon: icon,
      target: target, nid: ev.id, ts: ts, preview: preview
    });
    fetchProfiles([ev.pubkey]);
    if (fresh && !wasKnown && ev.created_at >= notifs.liveSince && !notifs.toasted.has(key)) {
      notifs.toasted.add(key);
      var p = getProfile(ev.pubkey);
      toast('🔔 ' + (profileName(p) || shortNpub(ev.pubkey)) + I18N.t('notif.' + action));
    }
    if (state.route.view === 'notifications') {
      notifs.seen.add(key);
      renderNotificationsList();
    } else {
      renderNotifBadge();
    }
  }

  function startNotificationsView(f, seq) {
    setStatus('connecting');
    if (!state.me) {
      setTimeout(function () {
        if (seq !== state.viewSeq) return;
        f.loaded = true;
        clearTimeout(f.offlineTimer);
        var feedEl = $('feed');
        feedEl.innerHTML = '';
        feedEl.appendChild(el('div', { class: 'empty' }, [
          svgIcon('i-bell'),
          el('p', { text: I18N.t('notif.joinFirst') })
        ]));
        setStatus('live');
      }, 30);
      return;
    }
    if (!notifs.subId) startNotifs();
    /* deferred: renderFeed() in onRoute clears #feed synchronously — render after it */
    setTimeout(function () {
      if (seq !== state.viewSeq) return;
      f.loaded = true;
      clearTimeout(f.offlineTimer);
      renderNotificationsList();
      markNotifsSeen();
      setStatus('live');
    }, 30);
  }

  function renderNotificationsList() {
    if (state.route.view !== 'notifications') return;
    var feedEl = $('feed');
    feedEl.innerHTML = '';
    feedEl.classList.remove('grid-mode');
    /* chronological (newest first); key tie-break keeps the order stable while
       events stream in from several relays */
    var list = Array.from(notifs.byKey.values()).sort(function (a, b) {
      return b.ts - a.ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    fetchProfiles(list.map(function (n) { return n.pk; }));
    if (!list.length) {
      feedEl.appendChild(el('div', { class: 'empty' }, [
        svgIcon('i-bell'),
        el('p', { text: I18N.t('notif.empty') })
      ]));
      return;
    }
    list.forEach(function (n) { feedEl.appendChild(notifRow(n)); });
  }

  function notifRow(n) {
    var p = getProfile(n.pk);
    var href = n.kind === 3 ? '#/p/' + n.pk : '#/e/' + (n.kind === 7 ? (n.target || n.nid) : n.nid);
    var li = el('li', { class: 'notif-row' + (notifs.seen.has(n.key) ? '' : ' unseen') });
    /* the avatar is its own link: it always leads to the sender's profile,
       even when the row itself opens the reacted/replied note */
    li.appendChild(el('a', { class: 'notif-avatar', href: '#/p/' + n.pk }, [peopleAvatar(n.pk)]));
    li.appendChild(el('a', { class: 'notif-link', href: href }, [
      el('div', { class: 'notif-who' }, [
        el('div', { class: 'notif-line' }, [
          svgIcon(n.icon, 'ic notif-ic'),
          el('bdi', { class: 'notif-name', text: profileName(p) || shortNpub(n.pk) }),
          el('span', { class: 'notif-action', text: I18N.t('notif.' + n.action) }),
          n.kind === 3 && isFollowing(n.pk) ? el('span', {
            class: 'follows-me-badge', text: I18N.t('profile.mutual')
          }) : null
        ]),
        n.preview ? el('div', { class: 'notif-preview', text: notifPreview(n.preview) }) : null
      ]),
      el('span', {
        class: 'notif-time', 'data-ts': n.ts,
        title: new Date(n.ts * 1000).toLocaleString(), text: timeAgo(n.ts)
      })
    ]));
    return li;
  }

  function notifPreview(s) {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > 90 ? s.slice(0, 88) + '…' : s;
  }

  /* ================= router ================= */

  function parseRoute() {
    var h = location.hash.replace(/^#\/?/, '');
    var parts = h.split('/').map(function (s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
    if (!parts[0]) return { view: 'home' };
    switch (parts[0]) {
      case 'home': return { view: 'home' };
      case 'explore': return { view: 'explore' };
      case 'tag': return { view: 'tag', tag: (parts[1] || '').toLowerCase().replace(/^#/, '') };
      case 'search': return { view: 'search', q: parts.slice(1).join('/') };
      case 'p': {
        var key = parts[1] || '';
        var pubkey = /^[0-9a-f]{64}$/.test(key.toLowerCase()) ? key.toLowerCase() : Nostr.pubkeyFromNpub(key);
        return { view: 'profile', key: key, pubkey: pubkey };
      }
      case 'e': {
        var id = parts[1] || '';
        if (!/^[0-9a-f]{64}$/.test(id)) {
          var nid = Nostr.idFromNote(id);
          if (nid) id = nid;
        }
        return { view: 'thread', id: id };
      }
      case 'reactions': return { view: 'reactions' };
      case 'notifications': return { view: 'notifications' };
      case 'dm': {
        if (parts[1]) {
          var dkey = parts[1];
          var dpk = /^[0-9a-fA-F]{64}$/.test(dkey) ? dkey.toLowerCase() : Nostr.pubkeyFromNpub(dkey);
          return { view: 'dmthread', pk: dpk };
        }
        return { view: 'dm' };
      }
      case 'g': return { view: 'group', id: parts[1] || '' };
      case 'circle': return { view: 'circle' };
      case 'archive': {
        var akey = parts[1] || '';
        /* 'all' (or no key) = global archive across every account */
        var apk = !akey || akey === 'all' ? 'all'
          : /^[0-9a-fA-F]{64}$/.test(akey) ? akey.toLowerCase() : Nostr.pubkeyFromNpub(akey);
        if (!apk) apk = 'all';
        var span = /^[0-7]$/.test(parts[3] || '') ? parts[3] : '0';
        return { view: 'archive', pubkey: apk, key: akey, date: parts[2] || '', span: span };
      }
      default: return { view: 'home' };
    }
  }

  function renderViewHead(route) {
    var head = $('view-head');
    head.innerHTML = '';
    var title = '';
    if (route.view === 'tag') title = '#' + route.tag;
    else if (route.view === 'search') title = I18N.t('view.search') + ': ' + route.q;
    else if (route.view === 'thread') title = I18N.t('view.thread');
    else if (route.view === 'reactions') title = I18N.t('view.reactions');
    else if (route.view === 'notifications') title = I18N.t('notif.pageTitle');
    else if (route.view === 'dm') title = I18N.t('dm.pageTitle');
    else if (route.view === 'dmthread') title = I18N.t('dm.threadTitle');
    else if (route.view === 'group') title = (groups.list[route.id] || {}).name || I18N.t('group.pageTitle');
      else if (route.view === 'archive') title = I18N.t(route.pubkey === 'all' ? 'archive.titleAll' : 'archive.title');
    if (title) {
      head.appendChild(backBtn());
      head.appendChild(el('span', { class: 'title', text: title }));
      if (route.view === 'search') {
        /* image search: toggle filtering results to posts with attachments */
        head.appendChild(el('button', {
          class: 'search-media-toggle' + (state.searchMedia ? ' on' : ''),
          title: I18N.t('search.mediaHint'),
          onclick: function () {
            state.searchMedia = !state.searchMedia;
            lsSet('searchMedia', state.searchMedia);
            renderViewHead(state.route);
            var fk = feedKeyFor(state.route);
            var sf = state.feeds.get(fk);
            if (sf && sf.loaded) renderFeed(fk);
          }
        }, [svgIcon('i-image'), el('span', { text: I18N.t('search.media') })]));
      }
    }
  }

  function setNavActive(route) {
    document.querySelectorAll('a[data-route]').forEach(function (a) {
      a.classList.toggle('active', a.dataset.route === route.view);
    });
  }

  function onRoute() {
    var route = parseRoute();
    state.route = route;
    var seq = ++state.viewSeq;
    closePeopleModal();

    /* close live subs of other feeds */
    state.feeds.forEach(function (f) {
      if (f.liveSub) { pool.unsub(f.liveSub); f.liveSub = null; }
    });

    updatePill(0);
    renderViewHead(route);
    setNavActive(route);
    var comp = $('composer');
    if (comp) comp.hidden = !(route.view === 'home' || route.view === 'explore');
    renderComposerAvatar();
    if (route.view === 'search') $('search-input').value = route.q;

    var feedKey = feedKeyFor(route);
    var feedEl = $('feed');
    feedEl.innerHTML = '';
    if (route.view === 'profile') {
      if (!route.pubkey) {
        feedEl.appendChild(el('div', { class: 'empty' }, [el('p', { text: 'invalid npub' })]));
        return;
      }
      var f = ensureFeed(feedKey, route, seq);
      renderFeed(feedKey);
      startProfile(route, f, seq);
      refreshStatus();
      return;
    }
    /* threads/reactions are one-shot: always refetch so a half-loaded visit can't get cached */
    if (route.view === 'thread' || route.view === 'reactions' || route.view === 'notifications' ||
      route.view === 'dm' || route.view === 'dmthread' || route.view === 'group' ||
      route.view === 'circle' || route.view === 'archive') state.feeds.delete(feedKey);
    ensureFeed(feedKey, route, seq);
    renderFeed(feedKey);
    refreshStatus();
  }

  function refreshStatus() {
    var f = state.feeds.get(feedKeyFor(state.route));
    if (f && f.loaded) setStatus(liveStatus());
  }

  /* ================= layer menus ================= */

  /* items: [{ icon, label, fn, danger }] or { sep: true } */
  function openLayerMenu(anchor, items) {
    var layer = $('menu-layer');
    layer.hidden = false;
    layer.innerHTML = '';
    var menu = el('div', { class: 'menu' });
    var pendingSep = false;
    items.forEach(function (it) {
      if (it.sep) { pendingSep = true; return; }
      if (pendingSep && menu.children.length) menu.appendChild(el('div', { class: 'menu-sep' }));
      pendingSep = false;
      menu.appendChild(el('button', {
        class: 'menu-item' + (it.danger ? ' danger' : ''),
        onclick: function (e) { e.stopPropagation(); closeMenu(); it.fn(); }
      }, [svgIcon(it.icon), el('span', { text: it.label })]));
    });
    layer.appendChild(menu);
    var rect = anchor.getBoundingClientRect();
    var mw = 230, mh = menu.offsetHeight || 210;
    var x = Math.min(rect.left, window.innerWidth - mw - 8);
    var y = rect.bottom + 6;
    if (y + mh > window.innerHeight - 8) y = Math.max(8, rect.top - mh - 6);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';

    layer.addEventListener('click', closeMenu);
    function closeMenu() {
      layer.hidden = true;
      layer.innerHTML = '';
      layer.removeEventListener('click', closeMenu);
    }
  }

  function toggleMute(pk) {
    if (state.muted.has(pk)) {
      state.muted.delete(pk);
      lsSet('muted', Array.from(state.muted));
      toast(I18N.t('toast.unmuted'));
    } else {
      state.muted.add(pk);
      lsSet('muted', Array.from(state.muted));
      document.querySelectorAll('.post[data-author="' + pk + '"]').forEach(function (n) { n.remove(); });
      people.rows.delete(pk);
      if (people.open) renderPeopleList();
      toast(I18N.t('toast.muted'));
    }
  }

  function openPostMenu(ev, anchor) {
    var link = 'https://njump.me/' + ev.id;
    openLayerMenu(anchor, [
      { icon: 'i-reply', label: I18N.t('menu.thread'), fn: function () { goHash('#/e/' + ev.id); } },
      { sep: true },
      { icon: 'i-copy', label: I18N.t('menu.copyText'), fn: function () { copyText(ev.content || ''); } },
      { icon: 'i-external', label: I18N.t('menu.copyLink'), fn: function () { copyText(link); } },
      { sep: true },
      { icon: 'i-external', label: I18N.t('menu.openClient'), fn: function () { window.open(link, '_blank', 'noopener'); } },
      { icon: 'i-external', label: I18N.t('menu.openClientAlt'), fn: function () { window.open('https://snort.social/e/' + ev.id, '_blank', 'noopener'); } },
      { icon: 'i-mute', label: state.muted.has(ev.pubkey) ? I18N.t('menu.unmute') : I18N.t('menu.mute'), fn: function () { toggleMute(ev.pubkey); }, danger: true }
    ]);
  }

  function openUserMenu(pk, anchor) {
    var npub = Nostr.npubFromPubkey(pk) || pk;
    var following = isFollowing(pk);
    var items = [
      { icon: 'i-user', label: I18N.t('menu.profile'), fn: function () { goHash('#/p/' + pk); } }
    ];
    if (pk !== state.me && canDm()) {
      items.push({ icon: 'i-mail', label: I18N.t('menu.dm'), fn: function () { goHash('#/dm/' + pk); } });
    }
    items.push(
      { icon: following ? 'i-check' : 'i-user', label: following ? I18N.t('follow.unfollow') : I18N.t('follow.do'), fn: function () { toggleFollow(pk); } },
      { icon: 'i-copy', label: I18N.t('menu.copyNpub'), fn: function () { copyText(npub); } },
      { sep: true },
      { icon: 'i-mute', label: state.muted.has(pk) ? I18N.t('menu.unmute') : I18N.t('menu.mute'), fn: function () { toggleMute(pk); }, danger: true }
    );
    openLayerMenu(anchor, items);
  }

  function openTagMenu(tag, anchor) {
    var hash = '#/tag/' + encodeURIComponent(tag);
    openLayerMenu(anchor, [
      { icon: 'i-hash', label: I18N.t('menu.openTag') + ' #' + tag, fn: function () { goHash(hash); } },
      { icon: 'i-copy', label: I18N.t('menu.copyLink'), fn: function () { copyText(location.origin + location.pathname + hash); } }
    ]);
  }

  /* ================= relay status widget ================= */

  function renderRelayStatus() {
    var box = $('relay-status');
    if (!box) return;
    box.innerHTML = '';
    pool.relays.forEach(function (r) {
      var cls = r.status === 'open' ? 'on' : (r.status === 'retry' ? 'err' : '');
      var host = r.url.replace(/^wss?:\/\//, '');
      box.appendChild(el('div', { class: 'relay-row' }, [
        el('span', { class: 'relay-dot ' + cls }),
        el('span', { class: 'relay-host', text: host })
      ]));
    });
    var st = pool.status();
    if (st.open === 0) setStatus('offline');
    else if (st.open > 0 && $('feed-status').querySelector('.spinner') && state.feeds.get(feedKeyFor(state.route)) && state.feeds.get(feedKeyFor(state.route)).loaded) {
      setStatus(liveStatus());
    }
  }

  /* ================= header controls ================= */

  function initSearch() {
    $('search-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var q = $('search-input').value.trim();
      if (!q) return;
      $('search-input').blur();
      if (q.indexOf('#') === 0 && q.length > 1) {
        goHash('#/tag/' + encodeURIComponent(q.slice(1)));
        return;
      }
      /* direct profile jump: npub / nprofile / hex pubkey / NIP-05 */
      var pk = directPubkey(q);
      if (pk) {
        goHash('#/p/' + pk);
        return;
      }
      if (looksLikeNip05(q)) {
        resolveNip05ToProfile(q);
        return;
      }
      /* bare date -> global post archive for that day */
      var dm = q.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
      if (dm) {
        var dd = new Date(parseInt(dm[1], 10), parseInt(dm[2], 10) - 1, parseInt(dm[3], 10));
        if (!isNaN(dd.getTime())) {
          goHash('#/archive/all/' + archiveFmtDate(dd));
          return;
        }
      }
      goHash('#/search/' + encodeURIComponent(q));
    });
    /* re-submitting the exact same query fires no hashchange */
    $('search-input').addEventListener('change', function () {
      var q = this.value.trim();
      if (q && location.hash === '#/search/' + encodeURIComponent(q)) onRoute();
    });
    /* expanded search mode: focus opens, blur/close button exits */
    var header = document.querySelector('.site-header');
    $('search-input').addEventListener('focus', function () {
      if (header) header.classList.add('search-open');
    });
    $('search-input').addEventListener('blur', function () {
      if (header) header.classList.remove('search-open');
    });
    var closeBtn = $('search-close');
    if (closeBtn) closeBtn.addEventListener('click', closeHeaderSearch);
  }

  function closeHeaderSearch() {
    var header = document.querySelector('.site-header');
    if (header) header.classList.remove('search-open');
    var inp = $('search-input');
    if (inp) inp.blur();
  }

  function goHash(hash) {
    if (location.hash === hash) onRoute();
    else location.hash = hash;
  }

  function directPubkey(q) {
    q = q.replace(/^nostr:/i, '').trim();
    if (/^[0-9a-fA-F]{64}$/.test(q)) return q.toLowerCase();
    var npub = q.match(new RegExp('^(npub1[' + Nostr.CHARS + ']{20,})$', 'i'));
    if (npub) return Nostr.pubkeyFromNpub(npub[1]);
    var nprof = q.match(new RegExp('^(nprofile1[' + Nostr.CHARS + ']{20,})$', 'i'));
    if (nprof) return Nostr.pubkeyFromNprofile(nprof[1]);
    return null;
  }

  function looksLikeNip05(q) {
    return /^[\w.\-+_]+@[\w.\-]+\.[\w.\-]+$/.test(q) || /^_@[\w.\-]+$/.test(q) && q.indexOf('.', q.indexOf('@')) > -1;
  }

  function resolveNip05ToProfile(q) {
    var m = q.match(/^([\w.\-+_]+)@([\w.\-]+)$/);
    if (!m) return;
    var name = m[1], domain = m[2];
    toast(I18N.t('search.resolving'));
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 5000) : null;
    fetch('https://' + domain + '/.well-known/nostr.json?name=' + encodeURIComponent(name), ctrl ? { signal: ctrl.signal } : {})
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var pk = j && j.names && (j.names[name] || j.names[name.toLowerCase()] || j.names[name.replace(/^_$/, '')]);
        if (pk && /^[0-9a-f]{64}$/.test(pk)) goHash('#/p/' + pk);
        else fallback();
      })
      .catch(fallback)
      .finally(function () { if (timer) clearTimeout(timer); });
    function fallback() {
      toast(I18N.t('search.profileNotFound'));
      goHash('#/search/' + encodeURIComponent(q));
    }
  }

  function initLangBtn() {
    var btn = $('lang-btn');
    function refresh() {
      btn.textContent = I18N.lang === 'ja' ? 'EN' : 'JA';
      btn.title = I18N.lang === 'ja' ? 'English' : '日本語';
    }
    btn.addEventListener('click', function () {
      I18N.set(I18N.lang === 'ja' ? 'en' : 'ja');
      refresh();
      rerenderDynamic();
    });
    refresh();
  }

  /* ================= color skins (background palettes) ================= */

  var SKINS = ['black', 'white', 'pink'];
  var SKIN_SWATCH = { black: '#000000', white: '#ffffff', pink: '#f6c9d9' };
  var SKIN_BG = { black: '#000000', white: '#ffffff', pink: '#fceef3' };

  function applySkin(name) {
    if (SKINS.indexOf(name) < 0) name = 'white';
    state.skin = name;
    lsSet('skin', name);
    var root = document.documentElement;
    root.setAttribute('data-skin', name);
    root.removeAttribute('data-theme'); /* skins fully define the palette */
    $('meta-theme-color').setAttribute('content', SKIN_BG[name]);
  }

  function initSkin() {
    applySkin(lsGet('skin', 'white'));
    $('skin-btn').addEventListener('click', function (e) {
      e.stopPropagation();
      openSkinMenu(e.currentTarget);
    });
  }

  function openSkinMenu(anchor) {
    var layer = $('menu-layer');
    layer.hidden = false;
    layer.innerHTML = '';
    var menu = el('div', { class: 'menu' });
    SKINS.forEach(function (name) {
      menu.appendChild(el('button', {
        class: 'menu-item' + (state.skin === name ? ' active' : ''),
        onclick: function (e) { e.stopPropagation(); close(); applySkin(name); }
      }, [
        el('span', { class: 'skin-swatch', style: 'background:' + SKIN_SWATCH[name] }),
        el('span', { text: I18N.t('skin.' + name) }),
        el('span', { class: 'spacer' }),
        state.skin === name ? svgIcon('i-check', 'ic check') : null
      ]));
    });
    layer.appendChild(menu);
    var rect = anchor.getBoundingClientRect();
    var mw = 230, mh = menu.offsetHeight || 300;
    var x = Math.min(rect.left - 60, window.innerWidth - mw - 8);
    var y = rect.bottom + 6;
    if (y + mh > window.innerHeight - 8) y = Math.max(8, rect.top - mh - 6);
    menu.style.left = Math.max(8, x) + 'px';
    menu.style.top = y + 'px';
    layer.addEventListener('click', close);
    function close() {
      layer.hidden = true;
      layer.innerHTML = '';
      layer.removeEventListener('click', close);
    }
  }

  function rerenderDynamic() {
    I18N.apply();
    onRoute();
    renderTrending();
    renderRelayStatus();
    renderJoinBtn();
    refreshViewModeBtn();
    updateTimes();
  }

  /* ================= misc UI ================= */

  function updateTimes() {
    document.querySelectorAll('[data-ts]').forEach(function (n) {
      n.textContent = timeAgo(parseInt(n.getAttribute('data-ts'), 10));
    });
  }

  function initUiEvents() {
    $('lightbox').addEventListener('click', function () {
      $('lightbox').hidden = true;
      $('lightbox-img').src = '';
    });
    $('new-posts').addEventListener('click', function () {
      /* auto-update mode: the pill stays hidden; kept for future manual-refresh use */
      window.scrollTo({ top: 0 });
    });
    /* infinite scroll */
    var sentinel = $('sentinel');
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        if (entries[0].isIntersecting) loadOlder(feedKeyFor(state.route));
      }, { rootMargin: '700px 0px' });
      io.observe(sentinel);
    } else {
      window.addEventListener('scroll', function () {
        if (window.innerHeight + window.scrollY > document.body.offsetHeight - 900) loadOlder(feedKeyFor(state.route));
      });
    }
    /* re-flow masonry columns on resize */
    var resizeT = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeT);
      resizeT = setTimeout(function () {
        if (useGrid()) {
          var f = state.feeds.get(feedKeyFor(state.route));
          if (f && f.loaded) renderFeed(feedKeyFor(state.route));
        }
      }, 250);
    });
  }

  /* ================= init ================= */

  function init() {
    I18N.init();
    initSkin();
    initLangBtn();
    initSearch();
    initJoin();
    initViewMode();
    initComposer();
    initProfileModal();
    initPeopleModal();
    initUiEvents();
    initNip59();
    initDm();
    initBackupModal();
    initGroupModal();
    $('notif-btn').addEventListener('click', function () { goHash('#/notifications'); });
    $('wallet-btn').addEventListener('click', openWalletModal);
    pool.connect();
    loadMyContacts();
    if (state.me) {
      loadMyRelayList(); /* cached NIP-65 list first, so the listeners below cover it */
      syncMyReactions();
      startNotifs();
    }
    renderRelayStatus();
    setInterval(updateTimes, 30000);
    setInterval(trendTick, 15000);
    setInterval(renderRelayStatus, 12000);
    window.addEventListener('hashchange', onRoute);
    onRoute();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
