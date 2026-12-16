/**
 * The one RSA operation of the protocol: PKCS#1 v1.5 with the exponent 3, encrypting the session key material
 * with the modulus the CertifyResp carries. A port of the `gwell` package's rsa.py (ha-yoosee, MIT).
 */
import { randomFillSync } from 'node:crypto';

import { beBytes, beValue } from './bytes.js';

const GUTE_EXPONENT = 3;

/** The modular power — the one arithmetic of the protocol's RSA, with the big exponents the keys carry. */
export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** The modular inverse — the private exponent d = e⁻¹ mod φ, the extended Euclid. */
export function modInv(e: bigint, m: bigint): bigint {
  let oldR = ((e % m) + m) % m;
  let oldS = 1n;
  let r = m;
  let s = 0n;
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % m) + m) % m;
}

/** The probable prime the protocol's keys use — odd, not 2 mod 3, and a witness over the small bases. */
function prime(bits: number, rand: (n: number) => Uint8Array): bigint {
  const witnesses = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];
  for (;;) {
    const bytes = rand(Math.ceil(bits / 8));
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    n |= 1n << BigInt(bits - 1);
    n |= 1n;
    if (n % 3n !== 2n) continue;
    if (witnesses.every((a) => modPow(a, n - 1n, n) === 1n)) return n;
  }
}

/** The key pair of the protocol's RSA — two probable primes, the modulus and the private exponent. */
export function rsaKeyPair(bits: number, rand: (n: number) => Uint8Array = (n) => randomFillSync(new Uint8Array(n))): { n: bigint; d: bigint } {
  const p = prime(bits, rand);
  const q = prime(bits, rand);
  return { n: p * q, d: modInv(BigInt(GUTE_EXPONENT), (p - 1n) * (q - 1n)) };
}

/** The server's half of the key exchange: the private decryption of the block the client sealed. */
export function rsaDecrypt(cipher: Uint8Array, n: bigint, d: bigint): Uint8Array {
  return beBytes(modPow(beValue(cipher), d, n), cipher.length);
}

/** The padding randomness of the protocol: nonzero bytes, drawn k at a time until enough of them remain. */
function paddingBytes(count: number, k: number, rand: (n: number) => Uint8Array): Uint8Array {
  const out = new Uint8Array(count);
  let filled = 0;
  while (filled < count) {
    for (const b of rand(k)) {
      if (b !== 0 && filled < count) out[filled++] = b;
    }
  }
  return out;
}

export function pkcs1V15Encrypt(
  data: Uint8Array,
  modulus: Uint8Array,
  exponent = GUTE_EXPONENT,
  rand: (n: number) => Uint8Array = (n) => randomFillSync(new Uint8Array(n)),
): Uint8Array {
  const k = modulus.length;
  if (data.length > k - 11) throw new Error('message too long for the modulus');
  const ps = paddingBytes(k - 3 - data.length, k, rand);
  const block = new Uint8Array(k);
  block[1] = 2;
  block.set(ps, 2);
  block[k - 1 - data.length] = 0;
  block.set(data, k - data.length);
  const n = beValue(modulus);
  if (n === 0n) throw new Error('empty modulus');
  return beBytes(modPow(beValue(block), BigInt(exponent), n), k);
}
