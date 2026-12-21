/* nip44.js — NIP-44 v2 encrypted payloads for Nostalgic.
   secp256k1 ECDH (via NostrSigner.ecdh, signer.js) + HKDF-SHA256 + ChaCha20
   + HMAC-SHA256, with the NIP-44 padding scheme and base64. Zero dependencies:
   HMAC/SHA-256 via WebCrypto (async), ChaCha20 in pure JS.
   Correctness can be checked anytime with window.__nostalgicSelfTest(),
   which runs the official NIP-44 test vectors. */
(function () {
  'use strict';

  /* ---------- byte helpers ---------- */
  function utf8Encode(s) { return new TextEncoder().encode(s); }
  function b64e(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function b64d(str) {
    var s = atob(str);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function hexStr(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }
  function unhexStr(h) {
    if (h.length % 2) throw new Error('invalid hex length');
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function concatBytes() {
    var len = 0, i;
    for (i = 0; i < arguments.length; i++) len += arguments[i].length;
    var out = new Uint8Array(len), o = 0;
    for (i = 0; i < arguments.length; i++) { out.set(arguments[i], o); o += arguments[i].length; }
    return out;
  }

  /* ---------- HMAC-SHA256 / HKDF-SHA256 (RFC 5869) ---------- */
  function hmac(keyBytes, msgBytes) {
    return crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      .then(function (k) { return crypto.subtle.sign('HMAC', k, msgBytes); })
      .then(function (buf) { return new Uint8Array(buf); });
  }
  function hkdfExtract(ikm, salt) { /* PRK = HMAC(salt, IKM) */
    return hmac(salt, ikm);
  }
  function hkdfExpand(prk, info, len) {
    /* T(i) = HMAC(PRK, T(i-1) || info || byte(i)) */
    var t = new Uint8Array(0), out = new Uint8Array(0), i = 1;
    function step() {
      return hmac(prk, concatBytes(t, info, new Uint8Array([i]))).then(function (ti) {
        t = ti;
        out = concatBytes(out, ti);
        if (out.length < len) { i += 1; return step(); }
        return out.slice(0, len);
      });
    }
    return step();
  }

  /* ---------- ChaCha20 (RFC 8439), starting counter 0 ---------- */
  function le32(b, o) { return ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0); }
  function rotl(v, c) { return ((v << c) | (v >>> (32 - c))) >>> 0; }
  function chachaBlock(key, counter, nonce) {
    var inp = new Uint32Array(16);
    inp[0] = 0x61707865; inp[1] = 0x3320646e; inp[2] = 0x79622d32; inp[3] = 0x6b206574;
    var i;
    for (i = 0; i < 8; i++) inp[4 + i] = le32(key, 4 * i);
    inp[12] = counter >>> 0;
    inp[13] = le32(nonce, 0); inp[14] = le32(nonce, 4); inp[15] = le32(nonce, 8);
    var x = new Uint32Array(inp);
    function qr(a, b, c, d) {
      x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 16);
      x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 12);
      x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 8);
      x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 7);
    }
    for (i = 0; i < 10; i++) {
      qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
      qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
    }
    var out = new Uint8Array(64);
    for (i = 0; i < 16; i++) {
      var v = (x[i] + inp[i]) >>> 0;
      out[4 * i] = v & 0xff; out[4 * i + 1] = (v >>> 8) & 0xff;
      out[4 * i + 2] = (v >>> 16) & 0xff; out[4 * i + 3] = (v >>> 24) & 0xff;
    }
    return out;
  }
  function chacha20(key, nonce12, data) {
    var out = new Uint8Array(data.length);
    var ctr = 0;
    for (var off = 0; off < data.length; off += 64, ctr++) {
      var ks = chachaBlock(key, ctr, nonce12);
      var n = Math.min(64, data.length - off);
      for (var i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
    }
    return out;
  }

  /* ---------- NIP-44 padding ---------- */
  function calcPaddedLen(unpaddedLen) {
    if (unpaddedLen <= 32) return 32;
    var nextPower = 1 << (Math.floor(Math.log2(unpaddedLen - 1)) + 1);
    var chunk = nextPower <= 256 ? 32 : nextPower / 8;
    return chunk * (Math.floor((unpaddedLen - 1) / chunk) + 1);
  }
  function u16be(n) { return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]); }
  function u32be(n) { return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]); }
  function pad(plaintextBytes) {
    var unpaddedLen = plaintextBytes.length;
    if (unpaddedLen < 1 || unpaddedLen > 4294967295) throw new Error('invalid plaintext length');
    var prefix = unpaddedLen >= 65536 ? concatBytes(new Uint8Array([0, 0]), u32be(unpaddedLen)) : u16be(unpaddedLen);
    var paddedLen = calcPaddedLen(unpaddedLen);
    var out = new Uint8Array(prefix.length + paddedLen);
    out.set(prefix, 0);
    out.set(plaintextBytes, prefix.length);
    return out;
  }
  function unpad(padded) {
    var firstTwo = (padded[0] << 8) | padded[1];
    var prefixLen, unpaddedLen;
    if (firstTwo === 0) {
      unpaddedLen = le32(padded, 2);
      if (unpaddedLen < 65536) throw new Error('invalid padding');
      prefixLen = 6;
    } else {
      unpaddedLen = firstTwo;
      prefixLen = 2;
    }
    var unpadded = padded.slice(prefixLen, prefixLen + unpaddedLen);
    if (unpaddedLen === 0 || unpadded.length !== unpaddedLen ||
        padded.length !== prefixLen + calcPaddedLen(unpaddedLen)) throw new Error('invalid padding');
    return unpadded;
  }

  /* ---------- NIP-44 v2 core ---------- */
  function equalConstTime(a, b) {
    if (a.length !== b.length) return false;
    var r = 0;
    for (var i = 0; i < a.length; i++) r |= a[i] ^ b[i];
    return r === 0;
  }
  function hmacAad(key, message, aad) {
    if (aad.length !== 32) throw new Error('AAD must be 32 bytes');
    return hmac(key, concatBytes(aad, message));
  }
  function getConversationKey(privBytes, pubHexStr) {
    var sharedX = NostrSigner.ecdh(privBytes, pubHexStr); /* 32-byte x coordinate, unhashed */
    return hkdfExtract(sharedX, utf8Encode('nip44-v2'));
  }
  function getMessageKeys(convKeyBytes, nonceBytes) {
    if (convKeyBytes.length !== 32) throw new Error('invalid conversation_key length');
    if (nonceBytes.length !== 32) throw new Error('invalid nonce length');
    return hkdfExpand(convKeyBytes, nonceBytes, 76).then(function (keys) {
      return { chachaKey: keys.slice(0, 32), chachaNonce: keys.slice(32, 44), hmacKey: keys.slice(44, 76) };
    });
  }
  function encrypt(plaintext, convKeyBytes, nonceBytes) {
    if (!nonceBytes) {
      nonceBytes = new Uint8Array(32);
      crypto.getRandomValues(nonceBytes);
    }
    if (nonceBytes.length !== 32) throw new Error('invalid nonce length');
    var padded = pad(utf8Encode(plaintext));
    return getMessageKeys(convKeyBytes, nonceBytes).then(function (mk) {
      var ciphertext = chacha20(mk.chachaKey, mk.chachaNonce, padded);
      return hmacAad(mk.hmacKey, ciphertext, nonceBytes).then(function (mac) {
        return b64e(concatBytes(new Uint8Array([2]), nonceBytes, ciphertext, mac));
      });
    });
  }
  function decrypt(payload, convKeyBytes) {
    if (!payload || payload[0] === '#') throw new Error('unknown version');
    if (payload.length < 132) throw new Error('invalid payload size');
    var data = b64d(payload);
    if (data.length < 99) throw new Error('invalid data size');
    if (data[0] !== 2) throw new Error('unknown version ' + data[0]);
    var nonce = data.slice(1, 33);
    var ciphertext = data.slice(33, data.length - 32);
    var mac = data.slice(data.length - 32);
    return getMessageKeys(convKeyBytes, nonce).then(function (mk) {
      return hmacAad(mk.hmacKey, ciphertext, nonce).then(function (calc) {
        if (!equalConstTime(calc, mac)) throw new Error('invalid MAC');
        return new TextDecoder().decode(unpad(chacha20(mk.chachaKey, mk.chachaNonce, ciphertext)));
      });
    });
  }

  /* ---------- public API (always returns a promise; sync errors are rejected) ---------- */
  window.NIP44 = {
    getConversationKey: function (privBytes, pubHexStr) {
      try { return getConversationKey(privBytes, pubHexStr).then(hexStr); }
      catch (e) { return Promise.reject(e); }
    },
    encrypt: function (plaintext, convKeyHexStr, nonceHexStr) {
      try { return encrypt(plaintext, unhexStr(convKeyHexStr), nonceHexStr ? unhexStr(nonceHexStr) : null); }
      catch (e) { return Promise.reject(e); }
    },
    decrypt: function (payloadB64, convKeyHexStr) {
      try { return decrypt(payloadB64, unhexStr(convKeyHexStr)); }
      catch (e) { return Promise.reject(e); }
    },
    /* test hooks */
    getMessageKeys: function (convKeyHexStr, nonceHexStr) {
      try {
        return getMessageKeys(unhexStr(convKeyHexStr), unhexStr(nonceHexStr)).then(function (mk) {
          return { chachaKey: hexStr(mk.chachaKey), chachaNonce: hexStr(mk.chachaNonce), hmacKey: hexStr(mk.hmacKey) };
        });
      } catch (e) { return Promise.reject(e); }
    },
    calcPaddedLen: calcPaddedLen
  };

  /* ---------- official NIP-44 test vectors (https://github.com/paulmillr/nip44) ---------- */
  var VECTORS = {
    convKeys: [
      { sec: '315e59ff51cb9209768cf7da80791ddcaae56ac9775eb25b6dee1234bc5d2268',
        pub: 'c2f9d9948dc8c7c38321e4b85c8558872eafa0641cd269db76848a6073e69133',
        out: '3dfef0ce2a4d80a25e7a328accf73448ef67096f65f79588e358d9a0eb9013f1' },
      { sec: 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364139',
        pub: '0000000000000000000000000000000000000000000000000000000000000002',
        out: '8b6392dbf2ec6a2b2d5b1477fc2be84d63ef254b667cadd31bd3f444c44ae6ba' },
      { sec: '0000000000000000000000000000000000000000000000000000000000000001',
        pub: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
        out: '3b4610cb7189beb9cc29eb3716ecc6102f1247e8f3101a03a1787d8908aeb54e' }
    ],
    twistPubs: [ /* pub not on curve — must be rejected */
      { sec: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
        pub: '0000000000000000000000000000000000000000000000000000000000000000' },
      { sec: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
        pub: 'eb1f7200aecaa86682376fb1c13cd12b732221e774f553b0a0857f88fa20f86d' }
    ],
    msgKeys: [
      { conv: 'a1a3d60f3470a8612633924e91febf96dc5366ce130f658b1f0fc652c20b3b54',
        nonce: 'e1e6f880560d6d149ed83dcc7e5861ee62a5ee051f7fde9975fe5d25d2a02d72',
        chachaKey: 'f145f3bed47cb70dbeaac07f3a3fe683e822b3715edb7c4fe310829014ce7d76',
        chachaNonce: 'c4ad129bb01180c0933a160c',
        hmacKey: '027c1db445f05e2eee864a0975b0ddef5b7110583c8c192de3732571ca5838c4' },
      { conv: 'a1a3d60f3470a8612633924e91febf96dc5366ce130f658b1f0fc652c20b3b54',
        nonce: 'e1d6d28c46de60168b43d79dacc519698512ec35e8ccb12640fc8e9f26121101',
        chachaKey: 'e35b88f8d4a8f1606c5082f7a64b100e5d85fcdb2e62aeafbec03fb9e860ad92',
        chachaNonce: '22925e920cee4a50a478be90',
        hmacKey: '46a7c55d4283cb0df1d5e29540be67abfe709e3b2e14b7bf9976e6df994ded30' }
    ],
    paddedLens: [
      [16, 32], [32, 32], [33, 64], [64, 64], [65, 96], [100, 128], [250, 256],
      [320, 320], [383, 384], [400, 448], [500, 512], [515, 640], [1020, 1024], [65536, 65536]
    ],
    roundtrips: [ /* 1st: byte-exact official vector; rest: decrypt + local roundtrip */
      { strict: true, conv: 'c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d',
        nonce: '0000000000000000000000000000000000000000000000000000000000000001',
        plaintext: 'a',
        payload: 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAjD35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb' },
      { conv: 'c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d',
        plaintext: '🍕🫃',
        payload: 'AvAAAAAAAAAAAAAAAAAAAPAAAAAAAAAAAAAAAAAAAAAPSKSK6is9ngkX2+cSq85Th16oRTISAOfhStnixqZziKMDvB0QQzgFZdjLTPicCJaV8nDITO+QfaQ61+KbWQIOO2Yj' },
      { conv: '3e2b52a63be47d34fe0a80e34e73d436d6963bc8f39827f327057a9986c20a45',
        plaintext: '表ポあA鷗ŒéＢ逍Üßªąñ丂㐀𠀀',
        payload: 'ArY1I2xC2yDwIbuNHN/1ynXdGgzHLqdCrXUPMwELJPc7s7JqlCMJBAIIjfkpHReBPXeoMCyuClwgbT419jUWU1PwaNl4FEQYKCDKVJz+97Mp3K+Q2YGa77B6gpxB/lr1QgoqpDf7wDVrDmOqGoiPjWDqy8KzLueKDcm9BVP8xeTJIxs=' },
      { conv: '3b15c977e20bfe4b8482991274635edd94f366595b1a3d2993515705ca3cedb8',
        plaintext: 'pepper👀їжак',
        payload: 'Ao1EQnE+udR5EXXLBA2Y1vxb6IZNbsL4nPCJWisrctGxY3AduCS+jTUgAAnfvKafkmpy15+i9YMwCdccisRa8SvzW671T2JO4LFSPX31K4kYUKelSAdSPwe9NwO6LhOsnoJ+' },
      { conv: '4f1538411098cf11c8af216836444787c462d47f97287f46cf7edb2c4915b8a5',
        plaintext: '( ͡° ͜ʖ ͡°)',
        payload: 'AiGAtSrmRfz59QgNgbHwtdbyzXf/PJhogrtUkVhGLzQHv4qhKQwnFQ54OjVMgqCea/Vj0YqBSdhqNR777TJ4zIUk7R0fnizp6l1zwgzWv7+ee6u+0/89KIjY5q1wu6inyuiv' },
      { conv: '75fe686d21a035f0c7cd70da64ba307936e5ca0b20710496a6b6b5f573377bdd',
        plaintext: 'الكل في المجمو عة (5)',
        payload: 'AjjRygq++eX1ZOiXYahs7gRXS2gl0+8gY7EK11iZ5LAjbOTrlfrxak5Lki42v2jMPpLSicy8eHjsWkkMtF0i925vOaKG/ZkMHh9ccQBdfTvgEGKzztedqDCAWb5TP1YwU1PsWaiiqG3+WgVvJiO4lUdMHXL7+zKKx8bgDtowzz4QAwI=' }
    ],
    invalidMac: [
      { conv: 'cff7bd6a3e29a450fd27f6c125d5edeb0987c475fd1e8d97591e0d4d8a89763c',
        payload: 'Agn/l3ULCEAS4V7LhGFM6IGA17jsDUaFCKhrbXDANholyySBfeh+EN8wNB9gaLlg4j6wdBYh+3oK+mnxWu3NKRbSvQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      { conv: 'cfcc9cf68bdfb00b11357f65bdc45e29156b69db424d20b3596919074f5bf957',
        payload: 'AmWxSwuUmqp9UsQX63U7OQ6K1thLI69L7G2b+j4DoIr0oRWQ8avl4OLqWZiTJ10vIgKrNqjoaX+fNhE9QqmR5g0f6BtUg1ijFMz71MO1D4lQLQfW7+UHva8PGYgQ1QpHlKgR' }
    ],
    invalidPadding: [
      { conv: '5254827d29177622d40a7b67cad014fe7137700c3c523903ebbe3e1b74d40214',
        payload: 'Anq2XbuLvCuONcr7V0UxTh8FAyWoZNEdBHXvdbNmDZHB573MI7R7rrTYftpqmvUpahmBC2sngmI14/L0HjOZ7lWGJlzdh6luiOnGPc46cGxf08MRC4CIuxx3i2Lm0KqgJ7vA' }
    ],
    invalidSizes: ['', 'Ag==', 'AqxgToSh3H7iLYRJjoWAM+vSv/Y1mgNlm6OWWjOYUClrFF8='],
    unknownVersion: [
      { conv: 'ca2527a037347b91bea0c8a30fc8d9600ffd81ec00038671e3a0f0cb0fc9f642',
        payload: '#Atqupco0WyaOW2IGDKcshwxI9xO8HgD/P8Ddt46CbxDbrhdG8VmJdU0MIDf06CUvEvdnr1cp1fiMtlM/GrE92xAc1K5odTpCzUB+mjXgbaqtntBUbTToSUoT0ovrlPwzGjyp' }
    ]
  };

  window.__nostalgicSelfTest = function () {
    var results = [];
    var tasks = [];
    function rec(name, ok, err) {
      results.push({ name: name, ok: !!ok, error: err == null ? null : String(err) });
    }
    function assertEq(name, p, expected) {
      tasks.push(p.then(function (got) {
        if (got !== expected) rec(name, false, 'expected ' + expected + ' got ' + got);
        else rec(name, true);
      }, function (e) { rec(name, false, e && e.message || e); }));
    }
    function expectThrow(name, p) {
      tasks.push(p.then(function (v) {
        rec(name, false, 'no error — got ' + v);
      }, function () { rec(name, true); }));
    }

    VECTORS.convKeys.forEach(function (v) {
      assertEq('convkey:' + v.out.slice(0, 8), window.NIP44.getConversationKey(unhexStr(v.sec), v.pub), v.out);
    });
    VECTORS.twistPubs.forEach(function (v) {
      expectThrow('twist-reject:' + v.pub.slice(0, 8), window.NIP44.getConversationKey(unhexStr(v.sec), v.pub));
    });
    VECTORS.msgKeys.forEach(function (v) {
      var name = 'msgkeys:' + v.nonce.slice(0, 8);
      tasks.push(window.NIP44.getMessageKeys(v.conv, v.nonce).then(function (mk) {
        var ok = mk.chachaKey === v.chachaKey && mk.chachaNonce === v.chachaNonce && mk.hmacKey === v.hmacKey;
        rec(name, ok, ok ? null : JSON.stringify(mk));
      }, function (e) { rec(name, false, e && e.message || e); }));
    });
    VECTORS.paddedLens.forEach(function (pair) {
      var got = window.NIP44.calcPaddedLen(pair[0]);
      rec('padlen:' + pair[0], got === pair[1], got === pair[1] ? null : 'got ' + got);
    });
    VECTORS.roundtrips.forEach(function (v, idx) {
      var name = 'roundtrip:' + idx;
      var p;
      if (v.strict) {
        /* byte-exact: our encryption must reproduce the official payload */
        p = window.NIP44.encrypt(v.plaintext, v.conv, v.nonce).then(function (payload) {
          if (payload !== v.payload) throw new Error('payload mismatch: ' + payload);
          return window.NIP44.decrypt(v.payload, v.conv);
        });
      } else {
        p = window.NIP44.decrypt(v.payload, v.conv).then(function (pt) {
          if (pt !== v.plaintext) throw new Error('decrypt mismatch: ' + pt);
          /* local roundtrip with a fresh nonce */
          return window.NIP44.encrypt(v.plaintext, v.conv);
        }).then(function (payload) {
          return window.NIP44.decrypt(payload, v.conv);
        });
      }
      tasks.push(p.then(function (pt) {
        if (pt !== v.plaintext) throw new Error('final mismatch: ' + pt);
        rec(name, true);
      }, function (e) { rec(name, false, e && e.message || e); }));
    });
    VECTORS.invalidMac.forEach(function (v, idx) {
      expectThrow('bad-mac:' + idx, window.NIP44.decrypt(v.payload, v.conv));
    });
    VECTORS.invalidPadding.forEach(function (v, idx) {
      expectThrow('bad-padding:' + idx, window.NIP44.decrypt(v.payload, v.conv));
    });
    VECTORS.invalidSizes.forEach(function (payload, idx) {
      expectThrow('bad-size:' + idx, window.NIP44.decrypt(payload, 'd61d3f09c7dfe1c0be91af7109b60a7d9d498920c90cbba1e137320fdd938853'));
    });
    VECTORS.unknownVersion.forEach(function (v, idx) {
      expectThrow('unknown-version:' + idx, window.NIP44.decrypt(v.payload, v.conv));
    });

    return Promise.all(tasks).then(function () {
      var failCount = 0;
      results.forEach(function (r) { if (!r.ok) failCount++; });
      return { pass: results.length - failCount, fail: failCount, details: results };
    });
  };
})();