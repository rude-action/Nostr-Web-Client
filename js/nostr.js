/* nostr.js — minimal Nostr client: bech32 (NIP-19) + relay pool over WebSocket.
   Zero dependencies. Signature verification is left to relays (NIP-01). */
(function () {
  'use strict';

  /* ---------------- bech32 (BIP-173) ---------------- */

  var CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  var CHARMAP = {};
  for (var ci = 0; ci < CHARSET.length; ci++) CHARMAP[CHARSET[ci]] = ci;

  function polymod(values) {
    var GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    var chk = 1;
    for (var i = 0; i < values.length; i++) {
      var top = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ values[i];
      for (var j = 0; j < 5; j++) {
        if ((top >> j) & 1) chk ^= GEN[j];
      }
    }
    return chk;
  }

  function hrpExpand(hrp) {
    var out = [], i;
    for (i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
    out.push(0);
    for (i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
    return out;
  }

  function convertBits(data, from, to, pad) {
    var acc = 0, bits = 0, out = [];
    var maxv = (1 << to) - 1;
    for (var i = 0; i < data.length; i++) {
      var value = data[i];
      if (value < 0 || (value >> from) !== 0) return null;
      acc = (acc << from) | value;
      bits += from;
      while (bits >= to) {
        bits -= to;
        out.push((acc >> bits) & maxv);
      }
    }
    if (pad) {
      if (bits) out.push((acc << (to - bits)) & maxv);
    } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
      return null;
    }
    return out;
  }

  function bech32Encode(hrp, data5) {
    var values = hrpExpand(hrp).concat(data5);
    var chk = polymod(values.concat([0, 0, 0, 0, 0, 0])) ^ 1;
    var out = hrp + '1';
    for (var i = 0; i < data5.length; i++) out += CHARSET[data5[i]];
    for (i = 0; i < 6; i++) out += CHARSET[(chk >> 5 * (5 - i)) & 31];
    return out;
  }

  function bech32Decode(str) {
    if (str.length < 8) throw new Error('too short');
    var pos = str.lastIndexOf('1');
    if (pos < 1 || pos + 7 > str.length) throw new Error('invalid separator');
    var hrp = str.slice(0, pos).toLowerCase();
    var lower = str.toLowerCase();
    if (lower !== str && str.toUpperCase() !== str) throw new Error('mixed case');
    var data = [];
    for (var i = pos + 1; i < lower.length; i++) {
      var v = CHARMAP[lower[i]];
      if (v === undefined) throw new Error('invalid char');
      data.push(v);
    }
    if (polymod(hrpExpand(hrp).concat(data)) !== 1) throw new Error('bad checksum');
    return { hrp: hrp, data: data.slice(0, data.length - 6) };
  }

  function hexToBytes(hex) {
    var out = [];
    for (var i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }

  function npubFromPubkey(hex) {
    if (!/^[0-9a-fA-F]{64}$/.test(hex || '')) return null;
    try {
      var data5 = convertBits(hexToBytes(hex.toLowerCase()), 8, 5, true);
      return bech32Encode('npub', data5);
    } catch (e) { return null; }
  }

  function pubkeyFromNpub(npub) {
    try {
      var dec = bech32Decode(String(npub).trim().toLowerCase());
      if (dec.hrp !== 'npub') return null;
      var bytes = convertBits(dec.data, 5, 8, false);
      if (!bytes || bytes.length !== 32) return null;
      return bytesToHex(bytes);
    } catch (e) { return null; }
  }

  /* HTTPS URL from lnurl1... bech32 (LUD-01, hrp = "lnurl"). */
  function lnurlDecode(lnurl) {
    try {
      var dec = bech32Decode(String(lnurl).trim());
      if (dec.hrp.toLowerCase() !== 'lnurl') return null;
      var bytes = convertBits(dec.data, 5, 8, false);
      if (!bytes) return null;
      var url = '';
      for (var i = 0; i < bytes.length; i++) url += String.fromCharCode(bytes[i]);
      return /^https:\/\//.test(url) ? url : null;
    } catch (e) { return null; }
  }

  /* Note id from note1... bech32 (same encoding as npub, different hrp). */
  function idFromNote(note) {
    try {
      var dec = bech32Decode(String(note).trim().toLowerCase());
      if (dec.hrp !== 'note') return null;
      var bytes = convertBits(dec.data, 5, 8, false);
      if (!bytes || bytes.length !== 32) return null;
      return bytesToHex(bytes);
    } catch (e) { return null; }
  }

  /* Pubkey from nprofile1... (NIP-19 TLV: type 0x02 = 32-byte pubkey). */
  function pubkeyFromNprofile(nprofile) {
    try {
      var dec = bech32Decode(String(nprofile).trim().toLowerCase());
      if (dec.hrp !== 'nprofile') return null;
      var bytes = convertBits(dec.data, 5, 8, false);
      if (!bytes) return null;
      var i = 0;
      while (i + 2 <= bytes.length) {
        var type = bytes[i], len = bytes[i + 1];
        if (i + 2 + len > bytes.length) return null;
        if (type === 0x02 && len === 32) return bytesToHex(bytes.slice(i + 2, i + 2 + len));
        i += 2 + len;
      }
      return null;
    } catch (e) { return null; }
  }

  /* ---------------- event sanity check ---------------- */

  function isValidEvent(ev) {
    return !!ev &&
      /^[0-9a-f]{64}$/.test(ev.id || '') &&
      /^[0-9a-f]{64}$/.test(ev.pubkey || '') &&
      typeof ev.kind === 'number' &&
      typeof ev.created_at === 'number' &&
      Array.isArray(ev.tags) &&
      typeof ev.content === 'string' &&
      typeof ev.sig === 'string';
  }

  /* ---------------- relay pool ---------------- */

  function RelayPool(urls) {
    this.relays = new Map();
    this.subs = new Map();
    this.subSeq = 0;
    this.onstatus = null;
    for (var i = 0; i < urls.length; i++) {
      this.relays.set(urls[i], {
        url: urls[i], ws: null, status: 'idle', retries: 0, timer: null, sentSubs: false
      });
    }
  }

  RelayPool.prototype.openRelay = function (r) {
    var self = this;
    if (r.ws && (r.ws.readyState === WebSocket.CONNECTING || r.ws.readyState === WebSocket.OPEN)) return;
    r.status = 'connecting';
    try { r.ws = new WebSocket(r.url); } catch (e) { return this.scheduleRetry(r); }

    r.ws.onopen = function () {
      r.status = 'open';
      r.retries = 0;
      r.sentSubs = true;
      self.subs.forEach(function (sub) {
        if (sub.allRelays || sub.relays.has(r.url)) self.sendReq(r, sub);
      });
      if (self.onstatus) self.onstatus();
    };
    r.ws.onmessage = function (e) {
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      self.handleMessage(r, msg);
    };
    r.ws.onclose = function () {
      r.status = 'retry';
      r.sentSubs = false;
      if (self.onstatus) self.onstatus();
      self.scheduleRetry(r);
    };
    r.ws.onerror = function () { /* close handler does the retry */ };
  };

  RelayPool.prototype.scheduleRetry = function (r) {
    var self = this;
    if (r.timer) return;
    var delay = Math.min(1000 * Math.pow(2, r.retries++), 30000);
    r.timer = setTimeout(function () {
      r.timer = null;
      self.openRelay(r);
    }, delay);
  };

  RelayPool.prototype.connect = function () {
    var self = this;
    this.relays.forEach(function (r) { self.openRelay(r); });
  };

  /* Grow the pool at runtime (e.g. with the user's NIP-65 relay list).
     Pool-wide subscriptions (no explicit relay list) start covering the new
     relay too, via sub.allRelays. */
  RelayPool.prototype.addRelay = function (url) {
    if (!/^wss:\/\/.+/.test(url || '') || this.relays.has(url)) return false;
    var r = { url: url, ws: null, status: 'idle', retries: 0, timer: null, sentSubs: false };
    this.relays.set(url, r);
    this.openRelay(r);
    if (this.onstatus) this.onstatus();
    return true;
  };

  /* Send one signed event to specific relays, opening short-lived sockets for
     URLs outside the pool (NIP-17 peer inboxes). Relays dedupe by event id. */
  RelayPool.prototype.publishTo = function (urls, ev) {
    (urls || []).forEach(function (url) {
      if (!/^wss:\/\/.+/.test(url)) return;
      var ws;
      try { ws = new WebSocket(url); } catch (e) { return; }
      ws.onopen = function () {
        try { ws.send(JSON.stringify(['EVENT', ev])); } catch (e) { /* ignore */ }
        setTimeout(function () { try { ws.close(); } catch (e) { /* ignore */ } }, 3000);
      };
      setTimeout(function () { try { ws.close(); } catch (e) { /* ignore */ } }, 12000);
    });
  };

  RelayPool.prototype.sendReq = function (r, sub) {
    try {
      var payload = ['REQ', sub.id].concat(sub.filters);
      r.ws.send(JSON.stringify(payload));
    } catch (e) { /* ignore */ }
  };

  /* sub(filters, opts) -> id
     opts: { relays: [urls] | null (all), onevent(ev, relayUrl), oneose(relayUrl), timeoutMs } */
  RelayPool.prototype.sub = function (filters, opts) {
    opts = opts || {};
    var id = 's' + (++this.subSeq) + '_' + Math.random().toString(36).slice(2, 7);
    var sub = {
      id: id,
      filters: filters,
      onevent: opts.onevent || null,
      oneose: opts.oneose || null,
      relays: new Set(opts.relays && opts.relays.length ? opts.relays : Array.from(this.relays.keys())),
      allRelays: !(opts.relays && opts.relays.length), /* follow relays added to the pool later */
      timer: null
    };
    this.subs.set(id, sub);
    var self = this;
    this.relays.forEach(function (r) {
      if (r.status === 'open' && sub.relays.has(r.url)) self.sendReq(r, sub);
    });
    if (opts.timeoutMs) {
      sub.timer = setTimeout(function () { self.unsub(id); }, opts.timeoutMs);
    }
    return id;
  };

  RelayPool.prototype.unsub = function (id) {
    var sub = this.subs.get(id);
    if (!sub) return;
    if (sub.timer) clearTimeout(sub.timer);
    this.subs.delete(id);
    this.relays.forEach(function (r) {
      if (r.status === 'open' && sub.relays.has(r.url)) {
        try { r.ws.send(JSON.stringify(['CLOSE', id])); } catch (e) { /* ignore */ }
      }
    });
  };

  RelayPool.prototype.unsubAll = function () {
    var ids = Array.from(this.subs.keys());
    for (var i = 0; i < ids.length; i++) this.unsub(ids[i]);
  };

  /* Broadcast a signed event (NIP-01 EVENT message) to all open relays. */
  RelayPool.prototype.publish = function (ev) {
    this.relays.forEach(function (r) {
      if (r.status === 'open') {
        try { r.ws.send(JSON.stringify(['EVENT', ev])); } catch (e) { /* ignore */ }
      }
    });
  };

  RelayPool.prototype.handleMessage = function (r, msg) {
    if (!Array.isArray(msg) || !msg.length) return;
    var type = msg[0], subId = msg[1], payload = msg[2];
    if (type === 'EVENT') {
      var sub = this.subs.get(subId);
      if (sub && sub.onevent && isValidEvent(payload)) {
        try { sub.onevent(payload, r.url); } catch (e) { console.error(e); }
      }
    } else if (type === 'EOSE') {
      var s = this.subs.get(subId);
      if (s && s.oneose) {
        try { s.oneose(r.url); } catch (e) { console.error(e); }
      }
    } else if (type === 'NOTICE') {
      console.warn('[relay notice]', r.url, payload);
    }
  };

  RelayPool.prototype.status = function () {
    var open = 0, total = 0;
    this.relays.forEach(function (r) {
      total++;
      if (r.status === 'open') open++;
    });
    return { open: open, total: total };
  };

  /* Private key (32 bytes) <-> nsec1... */
  function nsecFromPriv(bytes) {
    var data5 = convertBits(bytes, 8, 5, true);
    return data5 ? bech32Encode('nsec', data5) : null;
  }

  function privFromNsec(nsec) {
    try {
      var dec = bech32Decode(String(nsec).trim().toLowerCase());
      if (dec.hrp !== 'nsec') return null;
      var bytes = convertBits(dec.data, 5, 8, false);
      return bytes && bytes.length === 32 ? bytes : null;
    } catch (e) { return null; }
  }

  window.Nostr = {
    CHARS: CHARSET,
    npubFromPubkey: npubFromPubkey,
    nsecFromPriv: nsecFromPriv,
    privFromNsec: privFromNsec,
    pubkeyFromNpub: pubkeyFromNpub,
    pubkeyFromNprofile: pubkeyFromNprofile,
    idFromNote: idFromNote,
    lnurlDecode: lnurlDecode,
    isValidEvent: isValidEvent,
    RelayPool: RelayPool
  };
})();
