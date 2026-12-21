/* signer.js — in-browser key management and event signing without extensions.
   Implements BIP340 schnorr signatures (secp256k1, BigInt) and the NIP-01
   event id hash. Zero dependencies; hashing via WebCrypto (async).
   Keys stay in localStorage — use a throwaway key, not your main identity. */
(function () {
  'use strict';

  var P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
  var N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
  var GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
  var GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

  function mod(a, m) { var r = a % m; return r >= 0n ? r : r + m; }

  /* ---- Jacobian point arithmetic (a=0 curve) ---- */
  var INF = { x: 0n, y: 0n, z: 0n };
  var G = { x: GX, y: GY, z: 1n };

  function jDouble(p1) {
    if (p1.z === 0n || p1.y === 0n) return INF;
    var YY = p1.y * p1.y % P;
    var S = 4n * p1.x * YY % P;
    var M = 3n * p1.x * p1.x % P;
    var X = mod(M * M - 2n * S, P);
    var Y = mod(M * (S - X) - 8n * YY * YY, P);
    var Z = mod(2n * p1.y * p1.z, P);
    return { x: X, y: Y, z: Z };
  }

  function jAdd(p1, p2) {
    if (p1.z === 0n) return p2;
    if (p2.z === 0n) return p1;
    var Z1Z1 = p1.z * p1.z % P;
    var Z2Z2 = p2.z * p2.z % P;
    var U1 = p1.x * Z2Z2 % P;
    var U2 = p2.x * Z1Z1 % P;
    var S1 = p1.y * Z2Z2 * p2.z % P;
    var S2 = p2.y * Z1Z1 * p1.z % P;
    if (U1 === U2) {
      if (S1 !== S2) return INF;
      return jDouble(p1);
    }
    var H = mod(U2 - U1, P);
    var R = mod(S2 - S1, P);
    var HH = H * H % P;
    var HHH = HH * H % P;
    var V = U1 * HH % P;
    var X = mod(R * R - HHH - 2n * V, P);
    var Y = mod(R * (V - X) - S1 * HHH, P);
    var Z = mod(H * p1.z * p2.z, P);
    return { x: X, y: Y, z: Z };
  }

  function jMul(k, p1) {
    k = mod(k, N);
    var r = INF, a = p1;
    while (k > 0n) {
      if (k & 1n) r = jAdd(r, a);
      a = jDouble(a);
      k >>= 1n;
    }
    return r;
  }

  function toAffine(p1) {
    if (p1.z === 0n) return null;
    var zinv = modPow(p1.z, P - 2n, P);
    var zinv2 = zinv * zinv % P;
    return { x: p1.x * zinv2 % P, y: p1.y * zinv2 * zinv % P };
  }

  function modPow(b, e, m) {
    var r = 1n;
    b = mod(b, m);
    while (e > 0n) {
      if (e & 1n) r = r * b % m;
      b = b * b % m;
      e >>= 1n;
    }
    return r;
  }

  /* ---- byte helpers ---- */
  function bytesFromBigInt(v) {
    var hex = v.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    var out = new Uint8Array(32);
    var bytes = hex.length / 2;
    for (var i = 0; i < bytes; i++) out[32 - bytes + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function bigIntFromBytes(b) {
    var h = '0x';
    for (var i = 0; i < b.length; i++) h += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return BigInt(h);
  }
  function concatBytes() {
    var len = 0, i;
    for (i = 0; i < arguments.length; i++) len += arguments[i].length;
    var out = new Uint8Array(len), o = 0;
    for (i = 0; i < arguments.length; i++) { out.set(arguments[i], o); o += arguments[i].length; }
    return out;
  }
  function utf8(s) { return new TextEncoder().encode(s); }
  function hex(b) {
    var s = '';
    for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  }
  function unhex(h) {
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function sha256(bytes) {
    return crypto.subtle.digest('SHA-256', bytes).then(function (buf) { return new Uint8Array(buf); });
  }
  function taggedHash(tag) {
    var parts = Array.prototype.slice.call(arguments, 1);
    return sha256(utf8('BIP0340/' + tag)).then(function (t) {
      return sha256(concatBytes.apply(null, [t, t].concat(parts)));
    });
  }

  function xorBytes(a, b) {
    var out = new Uint8Array(a.length);
    for (var i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
    return out;
  }

  /* ---- keys ---- */
  function validPriv(d) { return d > 0n && d < N; }

  function pubkeyBytesFromPriv(privBytes) {
    var d = bigIntFromBytes(privBytes);
    if (!validPriv(d)) return null;
    var pt = toAffine(jMul(d, G));
    return bytesFromBigInt(pt.x);
  }

  function generatePriv() {
    for (var i = 0; i < 8; i++) {
      var b = new Uint8Array(32);
      crypto.getRandomValues(b);
      if (validPriv(bigIntFromBytes(b))) return b;
    }
    throw new Error('key generation failed');
  }

  /* ---- BIP340 signing (aux = zeros) ---- */
  function schnorrSign(msg32, privBytes) {
    var d = bigIntFromBytes(privBytes);
    if (!validPriv(d)) return Promise.reject(new Error('invalid private key'));
    var pt = toAffine(jMul(d, G));
    var px = bytesFromBigInt(pt.x);
    if (pt.y % 2n === 1n) d = N - d; /* x-only keys: force even Y */
    var dBytes = bytesFromBigInt(d);
    return taggedHash('aux', new Uint8Array(32)).then(function (ah) {
      var t = xorBytes(dBytes, ah);
      return taggedHash('nonce', t, px, msg32);
    }).then(function (rand) {
      var k0 = bigIntFromBytes(rand) % N;
      if (k0 === 0n) throw new Error('nonce overflow');
      var R = toAffine(jMul(k0, G));
      var rx = bytesFromBigInt(R.x);
      var k = R.y % 2n === 0n ? k0 : N - k0;
      return taggedHash('challenge', rx, px, msg32).then(function (ch) {
        var e = bigIntFromBytes(ch) % N;
        var s = mod(k + e * d, N);
        return hex(concatBytes(rx, bytesFromBigInt(s)));
      });
    });
  }

  /* ---- NIP-44 helpers: ECDH (x-only shared point) + BIP340 verify ---- */
  function liftX(xb) {
    var x = bigIntFromBytes(xb);
    if (x === 0n || x >= P) return null;
    var c = mod(x * x * x + 7n, P);
    var y = modPow(c, (P + 1n) / 4n, P);
    if (mod(y * y - c, P) !== 0n) return null; /* not on curve (twist point) */
    return { x: x, y: y, z: 1n };
  }
  function liftXEven(xb) {
    var pt = liftX(xb);
    if (pt && pt.y % 2n === 1n) pt.y = P - pt.y;
    return pt;
  }
  function ecdh(privBytes, pubX) {
    var d = bigIntFromBytes(privBytes);
    if (!validPriv(d)) throw new Error('invalid private key');
    var pt = liftX(typeof pubX === 'string' ? unhex(pubX) : pubX);
    if (!pt) throw new Error('invalid public key');
    var shared = toAffine(jMul(d, pt));
    if (!shared) return null;
    return bytesFromBigInt(shared.x); /* 32-byte x coordinate, unhashed */
  }
  function verifySchnorr(sigHexStr, pubXHexStr, msgBytes) {
    var P1 = liftXEven(unhex(pubXHexStr));
    if (!P1) return Promise.resolve(false);
    var sig = unhex(sigHexStr);
    if (sig.length !== 64) return Promise.resolve(false);
    var rx = sig.slice(0, 32);
    var s = bigIntFromBytes(sig.slice(32));
    if (s >= N) return Promise.resolve(false);
    var R = liftXEven(rx);
    if (!R) return Promise.resolve(false);
    var pub = unhex(pubXHexStr);
    return taggedHash('challenge', rx, pub, msgBytes).then(function (ch) {
      var e = bigIntFromBytes(ch) % N;
      var Rv = toAffine(jAdd(jMul(s, G), jMul(N - e, P1)));
      if (!Rv) return false;
      return Rv.x === R.x && Rv.y % 2n === 0n;
    });
  }

  /* ---- NIP-01 event id ---- */
  function eventId(ev) {
    var serialized = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
    return sha256(utf8(serialized)).then(hex);
  }

  function signWith(privBytes, ev) {
    var t = {};
    for (var k in ev) t[k] = ev[k];
    if (!t.pubkey) { /* derive the pubkey of the signing key when not set */
      var pb = pubkeyBytesFromPriv(privBytes);
      t.pubkey = pb ? hex(pb) : '';
    }
    return eventId(t).then(function (id) {
      return schnorrSign(unhex(id), privBytes).then(function (sig) {
        t.id = id;
        t.sig = sig;
        return t;
      });
    });
  }

  window.NostrSigner = {
    generate: function () {
      var priv = generatePriv();
      return { nsec: Nostr.nsecFromPriv(priv), priv: priv, pubkey: hex(pubkeyBytesFromPriv(priv)) };
    },
    pubkeyFromPriv: function (privBytes) {
      var pb = pubkeyBytesFromPriv(privBytes);
      return pb ? hex(pb) : null;
    },
    privFromNsec: function (nsec) { return Nostr.privFromNsec(nsec); },
    signWith: signWith,
    ecdh: ecdh,
    verifySchnorr: verifySchnorr
  };
})();
