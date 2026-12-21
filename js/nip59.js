/* nip59.js — NIP-59 gift wrap / NIP-17 sealed private messages for Nostalgic.
   rumor (unsigned event) → seal (kind 13, NIP-44 encrypted to the recipient,
   signed by the author) → gift wrap (kind 1059, random one-time key, p tag).
   unwrap() verifies the wrap id/signature, decrypts it, verifies the seal
   id/signature and that seal.pubkey matches the rumor pubkey, then decrypts
   the rumor. NIP-07 wallets exposing nip44.encrypt/decrypt are used when
   available; otherwise local nsec crypto via NIP44 (see provider below).
   app.js sets everything up with NIP59.init(provider). */
(function () {
  'use strict';

  var provider = null; /* set by app.js via NIP59.init */

  function nowSec() { return Math.floor(Date.now() / 1000); }
  function randPast() { /* up to ~2 days in the past (NIP-59 metadata hiding) */
    return nowSec() - Math.floor(Math.random() * 172800);
  }
  function utf8Encode(s) { return new TextEncoder().encode(s); }
  function unhexStr(h) {
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function hexStr(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }

  /* NIP-01 event id (same serialization as signer.js) */
  function eventId(ev) {
    var serialized = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
    return crypto.subtle.digest('SHA-256', utf8Encode(serialized)).then(function (buf) {
      return hexStr(new Uint8Array(buf));
    });
  }

  /* Unsigned event ("rumor") with its id computed. pubkey = provider's. */
  function rumor(template) {
    var ev = {
      kind: template.kind,
      content: template.content != null ? template.content : '',
      tags: template.tags || [],
      created_at: template.created_at || nowSec(),
      pubkey: provider.pubkey()
    };
    return eventId(ev).then(function (id) {
      ev.id = id;
      return ev;
    });
  }

  /* seal: kind 13, rumor JSON NIP-44-encrypted to the recipient, signed by ME */
  function sealTo(rumorEv, recipientPub) {
    return provider.encryptTo(recipientPub, JSON.stringify(rumorEv)).then(function (enc) {
      return provider.sign({ kind: 13, content: enc, created_at: randPast(), tags: [] });
    });
  }

  /* gift wrap: kind 1059, sealed event encrypted with a random one-time key */
  function wrapTo(sealed, recipientPub) {
    var rand = NostrSigner.generate();
    return NIP44.getConversationKey(rand.priv, recipientPub).then(function (ck) {
      return NIP44.encrypt(JSON.stringify(sealed), ck);
    }).then(function (enc) {
      return NostrSigner.signWith(rand.priv, {
        kind: 1059, pubkey: rand.pubkey, content: enc, created_at: randPast(), tags: [['p', recipientPub]]
      });
    });
  }

  /* convenience: rumor → seal → wrap, ready to publish to the recipient */
  function sealAndWrap(rumorEv, recipientPub) {
    return sealTo(rumorEv, recipientPub).then(function (sealed) {
      return wrapTo(sealed, recipientPub);
    });
  }

  /* unwrap: wrap → seal (verified) → rumor. All three layers are checked. */
  function unwrap(wrapEv) {
    if (!wrapEv || wrapEv.kind !== 1059) return Promise.reject(new Error('not a gift wrap'));
    return eventId(wrapEv).then(function (id) {
      if (id !== wrapEv.id) throw new Error('bad wrap id');
      return NostrSigner.verifySchnorr(wrapEv.sig, wrapEv.pubkey, unhexStr(wrapEv.id));
    }).then(function (ok) {
      if (!ok) throw new Error('bad wrap signature');
      return provider.decryptFrom(wrapEv.pubkey, wrapEv.content);
    }).then(function (sealJson) {
      var seal;
      try { seal = JSON.parse(sealJson); } catch (e) { throw new Error('bad seal json'); }
      if (!seal || seal.kind !== 13) throw new Error('not a seal');
      if ((seal.tags || []).length !== 0) throw new Error('seal tags not empty');
      if (typeof seal.id !== 'string' || seal.id.length !== 64) throw new Error('bad seal id');
      return eventId(seal).then(function (id) {
        if (id !== seal.id) throw new Error('bad seal id');
        return NostrSigner.verifySchnorr(seal.sig, seal.pubkey, unhexStr(seal.id));
      }).then(function (ok2) {
        if (!ok2) throw new Error('bad seal signature');
        /* the seal was encrypted to ME: decrypt with the seal author's pubkey */
        return provider.decryptFrom(seal.pubkey, seal.content);
      }).then(function (rumorJson) {
        var rum;
        try { rum = JSON.parse(rumorJson); } catch (e) { throw new Error('bad rumor json'); }
        if (rum.pubkey !== seal.pubkey) throw new Error('rumor/seal pubkey mismatch');
        return eventId(rum).then(function (rid) {
          if (rid !== rum.id) throw new Error('bad rumor id');
          return rum;
        });
      });
    });
  }

  window.NIP59 = {
    init: function (p) { provider = p; },
    rumor: rumor,
    sealTo: sealTo,
    wrapTo: wrapTo,
    sealAndWrap: sealAndWrap,
    unwrap: unwrap
  };
})();