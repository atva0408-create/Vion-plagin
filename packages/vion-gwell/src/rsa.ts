/**
 * The one RSA operation of the protocol: PKCS#1 v1.5 with the exponent 3, encrypting the session key material
 * with the modulus the CertifyResp carries. A port of the `gwell` package's rsa.py (ha-yoosee, MIT).
 */
import { randomFillSync } from 'node:crypto';

import { beBytes, beValue } from './bytes.js';

const GUTE_EXPONENT = 3;

function modPow(base: bigint, exp: number, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = BigInt(exp);
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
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
  return beBytes(modPow(beValue(block), exponent, n), k);
}
