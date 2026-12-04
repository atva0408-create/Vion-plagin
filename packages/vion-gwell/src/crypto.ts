/**
 * The crypts of the Gwell P2P protocol: RC5 for the gute frames and the media records, DES for the GW5 secret key
 * of the cloud, and the wire-password derivation (the MD5 fold with the weak-password XOR table, the affine
 * password of the calls). A port of the `gwell` package's crypto.py (ha-yoosee, MIT); the tables are its own, and
 * the spec checks every cipher against vectors the Python implementation produces.
 */
import { createHash } from 'node:crypto';

import { beBytes, beValue } from './bytes.js';

const M = 0xffffffff;
const P32 = 0xb7e15163;
const Q32 = 0x9e3779b9;
const ROUNDS = 6;

/** The 32-bit rotation with its zero case, as the protocol has it. */
function rotl(x: number, n: number): number {
  n &= 31;
  return n ? ((x << n) | (x >>> (32 - n))) & M : x >>> 0;
}

function rotr(x: number, n: number): number {
  n &= 31;
  return n ? ((x >>> n) | (x << (32 - n))) & M : x >>> 0;
}

/** RC5-32/12/16-style: 6 rounds over the key bytes, little-endian words. */
export class RC5 {
  readonly rounds: number;
  private readonly s: number[];

  constructor(key: Uint8Array, rounds = ROUNDS) {
    this.rounds = rounds;
    const t = 2 * (rounds + 1);
    const b = key.length;
    const c = Math.max(1, Math.ceil(b / 4));
    const L: number[] = new Array(c).fill(0);
    for (let i = b - 1; i >= 0; i--) L[Math.floor(i / 4)] = ((L[Math.floor(i / 4)] << 8) + key[i]) & M;
    const S: number[] = new Array(t).fill(0);
    S[0] = P32;
    for (let i = 1; i < t; i++) S[i] = (S[i - 1] + Q32) & M;
    let i = 0;
    let j = 0;
    let A = 0;
    let B = 0;
    for (let n = 0; n < 3 * Math.max(t, c); n++) {
      A = S[i] = rotl((S[i] + A + B) & M, 3);
      B = L[j] = rotl((L[j] + A + B) & M, (A + B) & 31);
      i = (i + 1) % t;
      j = (j + 1) % c;
    }
    this.s = S;
  }

  encryptBlock(block: Uint8Array, out?: Uint8Array, offset = 0): Uint8Array {
    const o = out ?? new Uint8Array(8);
    const at = out ? offset : 0;
    let A = block[0] | (block[1] << 8) | (block[2] << 16) | ((block[3] << 24) >>> 0);
    let B = block[4] | (block[5] << 8) | (block[6] << 16) | ((block[7] << 24) >>> 0);
    A = (A + this.s[0]) & M;
    B = (B + this.s[1]) & M;
    for (let i = 1; i <= this.rounds; i++) {
      A = (rotl((A ^ B) & M, B) + this.s[2 * i]) & M;
      B = (rotl((B ^ A) & M, A) + this.s[2 * i + 1]) & M;
    }
    o[at] = A & 0xff;
    o[at + 1] = (A >>> 8) & 0xff;
    o[at + 2] = (A >>> 16) & 0xff;
    o[at + 3] = (A >>> 24) & 0xff;
    o[at + 4] = B & 0xff;
    o[at + 5] = (B >>> 8) & 0xff;
    o[at + 6] = (B >>> 16) & 0xff;
    o[at + 7] = (B >>> 24) & 0xff;
    return o;
  }

  decryptBlock(block: Uint8Array, out?: Uint8Array, offset = 0): Uint8Array {
    const o = out ?? new Uint8Array(8);
    const at = out ? offset : 0;
    let A = block[0] | (block[1] << 8) | (block[2] << 16) | ((block[3] << 24) >>> 0);
    let B = block[4] | (block[5] << 8) | (block[6] << 16) | ((block[7] << 24) >>> 0);
    for (let i = this.rounds; i >= 1; i--) {
      B = (rotr((B - this.s[2 * i + 1]) & M, A) ^ A) & M;
      A = (rotr((A - this.s[2 * i]) & M, B) ^ B) & M;
    }
    B = (B - this.s[1]) & M;
    A = (A - this.s[0]) & M;
    o[at] = A & 0xff;
    o[at + 1] = (A >>> 8) & 0xff;
    o[at + 2] = (A >>> 16) & 0xff;
    o[at + 3] = (A >>> 24) & 0xff;
    o[at + 4] = B & 0xff;
    o[at + 5] = (B >>> 8) & 0xff;
    o[at + 6] = (B >>> 16) & 0xff;
    o[at + 7] = (B >>> 24) & 0xff;
    return o;
  }

  /** Encrypts or decrypts whole 8-byte blocks in place from `start`; the tail shorter than a block is left alone. */
  applyEcb(buf: Uint8Array, start: number, nblocks: number, encrypt: boolean): void {
    for (let k = 0; k < nblocks; k++) {
      const o = start + 8 * k;
      const block = buf.subarray(o, o + 8);
      if (encrypt) this.encryptBlock(block, buf, o);
      else this.decryptBlock(block, buf, o);
    }
  }
}

const GUTE_BASE_KEY = new TextEncoder().encode('www.gwell.cc');
const GUTE_HEADER_LEN = 0x18;
const MTP_CRYPT_OFFSET = 8;
const BASE = new RC5(GUTE_BASE_KEY);

/** The subkey a frame encrypts its own header with: its first words and its option tail. */
export function guteSubkey(frame: Uint8Array): Uint8Array {
  return new Uint8Array([...frame.subarray(0, 4), ...frame.subarray(0x14, 0x18)]);
}

function guteCrypt(frame: Uint8Array, sessionKey: RC5 | null, encrypt: boolean): Uint8Array {
  const f = Uint8Array.from(frame);
  if (f.length < GUTE_HEADER_LEN) throw new Error('gute frame shorter than its header');
  const mode = f[0x14] & 3;
  if (mode === 0) return f;
  let ctx: RC5;
  if (mode === 1) ctx = new RC5(guteSubkey(f));
  else if (mode === 2) {
    if (!sessionKey) throw new Error('gute mode 2 needs the session key');
    ctx = sessionKey;
  } else throw new Error('unknown gute encryption mode 3');
  const n = f[2] | (f[3] << 8);
  const nb = Math.max(0, (Math.min(n, f.length) - GUTE_HEADER_LEN) >> 3);
  const base = encrypt
    ? (b: Uint8Array, o: Uint8Array, at: number) => BASE.encryptBlock(b, o, at)
    : (b: Uint8Array, o: Uint8Array, at: number) => BASE.decryptBlock(b, o, at);
  const blk = encrypt
    ? (b: Uint8Array, o: Uint8Array, at: number) => ctx.encryptBlock(b, o, at)
    : (b: Uint8Array, o: Uint8Array, at: number) => ctx.decryptBlock(b, o, at);
  base(f.subarray(4, 12), f, 4);
  blk(f.subarray(0x0c, 0x14), f, 0x0c);
  ctx.applyEcb(f, GUTE_HEADER_LEN, nb, encrypt);
  return f;
}

export function guteDecrypt(frame: Uint8Array, sessionKey: RC5 | null = null): Uint8Array {
  return guteCrypt(frame, sessionKey, false);
}

export function guteEncrypt(frame: Uint8Array, sessionKey: RC5 | null = null): Uint8Array {
  return guteCrypt(frame, sessionKey, true);
}

/** A media record carries its own RC5 key in its first words; the crypt flag is the record type's bit 0. */
function mtpCrypt(record: Uint8Array, encrypt: boolean): Uint8Array {
  if (record.length < 4 || !(record[1] & 1)) return record;
  const n = Math.min(record[2] | (record[3] << 8), record.length);
  if (n < MTP_CRYPT_OFFSET) return record;
  const ctx = new RC5(record.subarray(0, 8));
  const out = Uint8Array.from(record);
  ctx.applyEcb(out, MTP_CRYPT_OFFSET, (n - MTP_CRYPT_OFFSET) >> 3, encrypt);
  return out;
}

export function mtpDecrypt(record: Uint8Array): Uint8Array {
  return mtpCrypt(record, false);
}

export function mtpEncrypt(record: Uint8Array): Uint8Array {
  return mtpCrypt(record, true);
}

// ---- the wire password ----

const XORTAB = [0x177bce1f, 0x4208abfb, 0xbf50695e, 0x5c04bb9a, 0x13ecf425, 0x76c479ad, 0x5b63c382, 0xac4217be, 0x8567656a, 0x568caae0];
const GWC = -0x5d1c6027 & M;

function mod999(x: number): number {
  return ((x >>> 0) % 999999999);
}

/** A value the firmware treats as weak: shorter than 6 digits, an arithmetic progression, or one repeated digit. */
function isWeak(value: number): boolean {
  const s = String(value & M);
  if (s.length < 6) return true;
  const base = s.charCodeAt(0) - s.charCodeAt(1);
  for (let i = 1; i < s.length - 1; i++) if (s.charCodeAt(i) - s.charCodeAt(i + 1) !== base) return false;
  return true;
}

/** The MD5 fold of a non-numeric password, with the weak values folded against the XOR table until one holds. */
export function encryptGw1(password: string): number {
  if (!password) return 0;
  const h = createHash('md5').update(password, 'utf8').digest('hex');
  const w = [0, 1, 2, 3].map((i) => parseInt(h.slice(i * 8, i * 8 + 8), 16));
  let x = mod999((w[0] ^ w[1] ^ w[2] ^ w[3]) >>> 0);
  for (let i = 0; i < 10 && isWeak(mod999(x)); i++) x = (x ^ XORTAB[i]) & M;
  return mod999(x);
}

/** Whether the password goes through the fold at all: a short numeric PIN passes through as itself. */
export function isNeedEncrypt(password: string | null): boolean {
  if (password === null) return false;
  const n = password.length;
  if (n < 6 || n > 30) return false;
  return !(password.length > 0 && /^[\x20-\x7e]*$/.test(password) && /^\d+$/.test(password) && n < 10);
}

/** The password int of the wire: a numeric PIN of 6..9 digits as itself, everything else through the fold. */
export function entryPwd(password: string | null): number {
  if (isNeedEncrypt(password)) return encryptGw1(password ?? '');
  if (!password) return 0;
  if (!/^\d+$/.test(password)) throw new Error('the password is neither a numeric PIN nor folded');
  return parseInt(password, 10) >>> 0;
}

/** The affine pass the call frames carry the password through; its inverse is gwDecodePassword. */
export function gwEncodePassword(value: number): number {
  let v = value & M;
  for (let i = 0; i < 0x11; i++) v = (Math.imul(v, GWC) + i) >>> 0;
  return v;
}

export function gwDecodePassword(value: number): number {
  const k = gwEncodePassword(0);
  const aInv = modInverse(modPow(BigInt(GWC), 0x11, 1n << 32n), 1n << 32n);
  const dv = (((value - k) % 4294967296) + 4294967296) % 4294967296;
  return Math.imul(dv, Number(aInv)) >>> 0;
}

function modPow(base: bigint, exp: number, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = BigInt(exp);
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function modInverse(a: bigint, m: bigint): bigint {
  let oldR = ((a % m) + m) % m;
  let r = m;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % m) + m) % m;
}

// ---- DES, for the GW5 secret key of the cloud ----

const DES_KEY = Uint8Array.from(Buffer.from('8a0b0557397e9ac1', 'hex'));
const GW5_XOR_SEED = Uint8Array.from(Buffer.from('8d0d0a37497c9dcd', 'hex'));

const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43,
  35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43,
  11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const DES_E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30,
  31, 32, 1,
];
const DES_P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const DES_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14,
  6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const DES_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42,
  50, 36, 29, 32,
];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const DES_SBOX = [
  [
    [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7],
    [0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8],
    [4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0],
    [15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  ],
  [
    [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10],
    [3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5],
    [0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15],
    [13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  ],
  [
    [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8],
    [13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1],
    [13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7],
    [1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  ],
  [
    [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15],
    [13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9],
    [10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4],
    [3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  ],
  [
    [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9],
    [14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6],
    [4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14],
    [11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  ],
  [
    [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11],
    [10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8],
    [9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6],
    [4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  ],
  [
    [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1],
    [13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6],
    [1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2],
    [6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  ],
  [
    [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7],
    [1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2],
    [7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8],
    [2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
  ],
];

function desPermute(value: bigint, width: number, table: number[]): bigint {
  let out = 0n;
  for (const position of table) out = (out << 1n) | ((value >> BigInt(width - position)) & 1n);
  return out;
}

/** The 16 subkeys of a DES key: the 28-bit halves rotated by the schedule, as the protocol's own DES does. */
export function desKeys(key: Uint8Array): bigint[] {
  const m28 = (1n << 28n) - 1n;
  const key56 = desPermute(beValue(key), 64, DES_PC1);
  let c = key56 >> 28n;
  let d = key56 & m28;
  const keys: bigint[] = [];
  for (const shift of DES_SHIFTS) {
    c = ((c << BigInt(shift)) | (c >> BigInt(28 - shift))) & m28;
    d = ((d << BigInt(shift)) | (d >> BigInt(28 - shift))) & m28;
    keys.push(desPermute((c << 28n) | d, 56, DES_PC2));
  }
  return keys;
}

/** One DES block, encrypted or decrypted (the decryption feeds the subkeys in reverse). */
export function desBlock(block: Uint8Array, keys: bigint[], decrypt: boolean): Uint8Array {
  const bits = desPermute(beValue(block), 64, DES_IP);
  let left = bits >> 32n;
  let right = bits & 0xffffffffn;
  const order = decrypt ? [...keys].reverse() : keys;
  for (const key of order) {
    const expanded = desPermute(right, 32, DES_E) ^ key;
    let sOut = 0n;
    for (let i = 0; i < 8; i++) {
      const six = Number((expanded >> BigInt(42 - 6 * i)) & 0x3fn);
      const row = ((six & 0x20) >> 4) | (six & 1);
      const col = (six >> 1) & 0xf;
      sOut = (sOut << 4n) | BigInt(DES_SBOX[i][row][col]);
    }
    const p = desPermute(sOut, 32, DES_P);
    const oldLeft = left;
    left = right;
    right = oldLeft ^ p;
  }
  return beBytes(desPermute((right << 32n) | left, 64, DES_FP), 8);
}

function gw5PasswordKey(userId: number): Uint8Array {
  let seed = (userId & M) >>> 0;
  for (let i = 0; i < 32; i++) seed = (Math.imul(seed, 0xdf7b0817) + i * 3 + 0x98e59) >>> 0;
  const key = Uint8Array.from(GW5_XOR_SEED);
  for (let i = 0; i < 2; i++) {
    seed = (Math.imul(seed, 0x44087152) + i * 2) >>> 0;
    const word = (key[i * 4] | (key[i * 4 + 1] << 8) | (key[i * 4 + 2] << 16) | (key[i * 4 + 3] << 24)) >>> 0;
    const x = (word ^ seed) >>> 0;
    key[i * 4] = x & 0xff;
    key[i * 4 + 1] = (x >>> 8) & 0xff;
    key[i * 4 + 2] = (x >>> 16) & 0xff;
    key[i * 4 + 3] = (x >>> 24) & 0xff;
  }
  return key;
}

/**
 * The cloud's secret key of an account (the GW5 value) as the password text: base64 DES blocks xored with a key
 * derived from the user id. `limit` cuts the output, as the Python one has it.
 */
export function decryptGw5(userId: number | string, secretKey: string, limit = 128): string {
  if (limit < 8) throw new Error('GW5 output limit must be at least 8');
  if (!/^\d+$/.test(String(userId)) || !/^[A-Za-z0-9+/]*={0,2}$/.test(secretKey)) {
    throw new Error('invalid GW5 user id or base64 secret key');
  }
  const seed = (parseInt(String(userId), 10) | 0x80000000) >>> 0;
  const encoded = Buffer.from(secretKey, 'base64');
  if (encoded.length === 0 || encoded.length % 8 !== 0) throw new Error('GW5 secret key must decode to whole DES blocks');
  const xorKey = gw5PasswordKey(seed);
  const keys = desKeys(DES_KEY);
  const plain: number[] = [];
  for (let offset = 0; offset < Math.min(encoded.length, limit); offset += 8) {
    const block = new Uint8Array(8);
    for (let i = 0; i < 8; i++) block[i] = encoded[offset + i] ^ xorKey[i];
    plain.push(...desBlock(block, keys, false));
  }
  const nul = plain.indexOf(0);
  const bytes = nul >= 0 ? plain.slice(0, nul) : plain;
  if (bytes.some((b) => b > 127)) throw new Error('GW5 secret key did not decode to an ASCII password');
  return Buffer.from(bytes).toString('ascii').trim();
}
