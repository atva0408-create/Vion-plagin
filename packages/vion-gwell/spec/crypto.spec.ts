// RC5, the gute and mtp ciphers, the password derivations and DES — every vector below is what the Python
// implementation of the same protocol produces (spec/crypto-vectors.json, generated with a fixed seed).
// Run: npx tsx spec/crypto.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RC5, decryptGw5, desBlock, desKeys, entryPwd, encryptGw1, guteDecrypt, guteEncrypt,
  gwDecodePassword, gwEncodePassword, isNeedEncrypt, mtpDecrypt, mtpEncrypt,
} from '../src/crypto.js';
import { runTests, test } from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL('./crypto-vectors.json', import.meta.url), 'utf8')) as {
  rc5: { key: string; blk: string; enc: string; dec: string }[];
  gute: { frame: string; enc: string; dec: string; session: string | null }[];
  mtp: { rec: string; enc: string; dec: string }[];
  gw1: Record<string, number>;
  entry: Record<string, number | string>;
  needenc: Record<string, boolean>;
  gwenc: { v: number; enc: number; dec: number }[];
  des: { key: string; blk: string; enc: string; dec: string };
  desrt: { key: string; blk: string; enc: string; dec: string }[];
  gw5: { uid: number; secret: string; text: string }[];
};

const unhex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

test('RC5: every block vector encrypts and decrypts back, as the Python RC5 does', () => {
  for (const v of vectors.rc5) {
    const ctx = new RC5(unhex(v.key));
    assert.equal(hex(ctx.encryptBlock(unhex(v.blk))), v.enc, `encrypt ${v.key}/${v.blk}`);
    assert.equal(hex(ctx.decryptBlock(unhex(v.enc))), v.dec, `decrypt ${v.key}/${v.enc}`);
  }
});

test('gute: mode 1 (the frame subkey) and mode 2 (the session key) encrypt and decrypt back', () => {
  for (const v of vectors.gute) {
    const key = v.session ? new RC5(unhex(v.session)) : null;
    const enc = guteEncrypt(unhex(v.frame), key);
    assert.equal(hex(enc), v.enc, `encrypt ${v.frame} session=${v.session}`);
    assert.equal(hex(guteDecrypt(enc, key)), v.dec, `decrypt ${v.enc}`);
  }
});

test('mtp: a record with the crypt flag round-trips', () => {
  for (const v of vectors.mtp) {
    const enc = mtpEncrypt(unhex(v.rec));
    assert.equal(hex(enc), v.enc);
    assert.equal(hex(mtpDecrypt(enc)), v.dec);
  }
});

test('the MD5 fold: every weak and strong password lands where the Python fold lands', () => {
  for (const [password, value] of Object.entries(vectors.gw1)) assert.equal(encryptGw1(password), value, password);
});

test('entryPwd: a numeric PIN passes through, the rest goes through the fold, a short word is an error', () => {
  for (const [password, value] of Object.entries(vectors.entry)) {
    const input = password === 'None' ? null : password;
    if (typeof value === 'string') assert.throws(() => entryPwd(input), undefined, `${password}: ${value}`);
    else assert.equal(entryPwd(input), value, password);
  }
});

test('isNeedEncrypt: the numeric PIN window of the protocol, and nothing else', () => {
  for (const [password, value] of Object.entries(vectors.needenc)) {
    const input = password === 'None' ? null : password;
    assert.equal(isNeedEncrypt(input), value, password);
  }
});

test('the affine password: encoding inverts itself', () => {
  for (const v of vectors.gwenc) {
    assert.equal(gwEncodePassword(v.v), v.enc);
    assert.equal(gwDecodePassword(v.enc), v.v);
  }
});

test('DES: the FIPS vector, then random keys round-trip', () => {
  const keys = desKeys(unhex(vectors.des.key));
  const enc = desBlock(unhex(vectors.des.blk), keys, false);
  assert.equal(hex(enc), '85e813540f0ab405', 'the known DES answer');
  assert.equal(hex(enc), vectors.des.enc);
  assert.equal(hex(desBlock(enc, keys, true)), vectors.des.dec);
  for (const v of vectors.desrt) {
    const k = desKeys(unhex(v.key));
    const e = desBlock(unhex(v.blk), k, false);
    assert.equal(hex(e), v.enc, v.key);
    assert.equal(hex(desBlock(e, k, true)), v.dec, v.key);
  }
});

test('decryptGw5: the cloud secret key as text, or the same error the Python one raises', () => {
  for (const v of vectors.gw5) {
    if (v.text.startsWith('ERR:')) {
      assert.throws(() => decryptGw5(v.uid, v.secret), new Error(v.text.slice(4)));
    } else {
      assert.equal(decryptGw5(v.uid, v.secret), v.text);
    }
  }
});

void runTests();
