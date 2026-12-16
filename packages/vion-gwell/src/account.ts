/**
 * The cloud sign-in of Gwell: the app's keys, the signed login and device-list requests, and the account the login
 * returns — the P2P session is built on what the login hands over. A port of the `gwell` package's account.py
 * (ha-yoosee, MIT): the java hashes, the anonymous access id, the HMAC signatures over the sorted pairs.
 */
import { createHash, createHmac, randomInt } from 'node:crypto';

import type { P2PAccount } from './cloud.js';

export const LOGIN_URL = 'https://openapi-iot.cloudlinks.cn/openapi/app/user/login/account';
export const LOGIN_HOST = 'openapi-iot.cloudlinks.cn';
export const DEVICE_LIST_URL = 'https://openapi-iot.cloudlinks.cn/openapi/v2/user/device/list';
export const DEVICE_LIST_HOST = 'openapi-iot.cloudlinks.cn';
export const APP_NAME = 'Yoosee';
export const PKG_NAME = 'com.yoosee';
export const APP_VERSION = '3016239';
export const API_VERSION = 2;
export const PLATFORM = 1;
export const TERMINAL_OS = 3;
export const FUNC_SUPPORT = 1;
export const CHANNEL = 'google';
export const DEVICE_PLATFORM = 1;
export const DEVICE_CHANNEL = 'googleplay';
export const DEVICE_FUNC_SUPPORT = 7;

const M = 0xffffffff;
const M64 = (1n << 64n) - 1n;
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The keys of the Yoosee app the cloud knows the client by. */
export interface AppKeys {
  appId: string;
  iotVideoAppId: string;
  appToken: string;
}

/** Read application credentials only in the calling server process. */
export function appKeysFromEnvironment(env: NodeJS.ProcessEnv = process.env): AppKeys {
  const appId = env.VION_GWELL_APP_ID?.trim();
  const iotVideoAppId = env.VION_GWELL_IOT_APP_ID?.trim();
  const appToken = env.VION_GWELL_APP_TOKEN?.trim();
  if (!appId || !iotVideoAppId || !appToken) throw new Error('Gwell application credentials have not been configured');
  return { appId, iotVideoAppId, appToken };
}

export class LoginError extends Error {
  constructor(
    readonly code: unknown,
    readonly msg: unknown,
  ) {
    super(`login failed: code=${code} msg=${msg}`);
  }
}

const utf8 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'utf8'));
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export function passwordHash(password: string): string {
  return createHash('md5').update(password, 'utf8').digest('hex');
}

export function versionCode(name: string): number {
  const [a, b, c, d] = name.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/** The java string hash the unique id is built from: UTF-16 code units, h * 31 + unit. */
export function javaStringHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
}

function uuidFromBigInt(v: bigint): string {
  const h = v.toString(16).padStart(32, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The stable per-installation unique id: the java hash of a seed in the high word, a fixed value in the low one. */
export function phoneUuid(seed: string): string {
  const msb = BigInt(javaStringHash(seed)) & M64;
  const lsb = BigInt(-905839116) & M64;
  return uuidFromBigInt((msb << 64n) | lsb);
}

function bkdr32(s: Uint8Array): number {
  let h = 0;
  for (const b of s) h = (Math.imul(h, 131) + b) >>> 0;
  return h >>> 0;
}

function leValue(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function xorChain(buf: Uint8Array): void {
  const n = buf.length;
  for (let i = 0; i < n; i++) buf[i] ^= buf[(i + 1) % n];
}

/** The anonymous access id of a moment: the app tag hashed into its bytes, the minutes and a random in the tail. */
export function anonymousAccessId(tag: string, unixS: number, rnd: number): bigint {
  let v = (0xe0n << 56n) | ((BigInt(bkdr32(utf8(tag))) & 0xffffffn) << 32n);
  v |= ((BigInt(Math.floor((unixS >>> 0) / 60)) << 5n) | BigInt(rnd & 0x1f)) & 0xffffffffn;
  const b = new Uint8Array(8);
  for (let i = 0; i < 8; i++) b[i] = Number((v >> BigInt(8 * i)) & 0xffn);
  const mid = b.slice(1, 7);
  xorChain(mid);
  b.set(mid, 1);
  return leValue(b);
}

/** The access id as the 32-digit base-32 string of the protocol, its digits skipping the leading zeros. */
export function tostr32Digit(v: bigint): string {
  const x = (v ^ 0x7e18fc2d035a4b69n) & M64;
  let out = '';
  for (let shift = 60; shift >= 0; shift -= 5) {
    const d = Number((x >> BigInt(shift)) & 0x1fn);
    if (d || out) out += B32[d];
  }
  return out;
}

/** The anonymous key pair of a moment: the access id as a decimal string and the HMAC secret of the signature. */
export function anonymousSecureKey(tag: string, unixS: number, rnd: number): [string, string] {
  const v = anonymousAccessId(tag, unixS, rnd);
  const secret = createHmac('md5', utf8(tag)).update(tostr32Digit(v), 'utf8').digest('hex');
  return [v.toString(), secret];
}

export const toJson = (obj: unknown): string => JSON.stringify(obj);

function longOrZero(s: unknown): number {
  const n = Number(s);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return 0;
  return n >= -(2 ** 63) && n < 2 ** 63 ? n : 0;
}

function s32(n: number): number {
  return (n & M) | 0;
}

function optStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (typeof v === 'object') return JSON.stringify(v) ?? '';
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- a symbol or a function, both stringify themselves
  return String(v);
}

function javaInt(s: unknown): number {
  const t = optStr(s) ?? '';
  if (!/^-?\d+$/.test(t)) return 0;
  const n = Number(t);
  return n >= -(2 ** 31) && n < 2 ** 31 ? n : 0;
}

function loginBody(
  keys: AppKeys,
  email: string,
  password: string,
  uniqueId: string,
  loginRegion: string,
  accessId: string,
  language: string,
  region: string,
): Record<string, unknown> {
  return {
    email,
    pwd: passwordHash(password),
    uniqueId,
    loginRegion,
    loginMode: 'email',
    language,
    terminalOS: TERMINAL_OS,
    pkgName: PKG_NAME,
    appName: APP_NAME,
    appId: keys.appId,
    appToken: keys.appToken,
    apiVersion: API_VERSION,
    platform: PLATFORM,
    channel: CHANNEL,
    region,
    regRegion: '',
    accessId: longOrZero(accessId),
    appVersion: APP_VERSION,
    funcSupport: FUNC_SUPPORT,
  };
}

function deviceListBody(keys: AppKeys, account: P2PAccount, region: string, language: string, lastDeviceId: number): Record<string, unknown> {
  const body: Record<string, unknown> = {
    region,
    lastDeviceId,
    language,
    terminalOS: TERMINAL_OS,
    pkgName: PKG_NAME,
    appVersion: APP_VERSION,
    appName: APP_NAME,
    appId: keys.appId,
    appToken: keys.appToken,
    apiVersion: API_VERSION,
    platform: DEVICE_PLATFORM,
    channel: DEVICE_CHANNEL,
  };
  if (account.regRegion) body.regRegion = account.regRegion;
  body.accessId = longOrZero(account.accessId);
  body.funcSupport = DEVICE_FUNC_SUPPORT;
  return body;
}

/** The HMAC-SHA1 signature the cloud checks: the sorted "key:value" lines under the shared secret, base64. */
export function signature(pairs: Record<string, string>, secret: string | Uint8Array): string {
  const msg = Object.keys(pairs)
    .sort()
    .map((k) => `${k}:${pairs[k]}`)
    .join('\n');
  return createHmac('sha1', secret).update(msg, 'utf8').digest('base64');
}

/** The signing key inside an access token: its first 128 hex chars, the bytes 48..64 of them. */
export function tokenSigningKey(accessToken: string): Uint8Array {
  if (typeof accessToken !== 'string' || accessToken.length < 128) throw new Error('access token is too short');
  const raw = Buffer.from(accessToken.slice(0, 128), 'hex');
  if (raw.length < 64) throw new Error('access token is not hex');
  return Uint8Array.from(raw.subarray(48, 64));
}

export function tokenSignature(pairs: Record<string, string>, accessToken: string): string {
  return signature(pairs, tokenSigningKey(accessToken));
}

export interface SignedRequest {
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface LoginRequestOptions {
  uniqueId: string;
  loginRegion: string;
  language: string;
  region: string;
  area: string;
  nowMs?: number;
  nonce?: number;
  rnd?: number;
}

/** The signed login request of the account; the timestamp and the nonce are injectable for the specs. */
export function buildLoginRequest(keys: AppKeys, email: string, password: string, options: LoginRequestOptions): SignedRequest {
  const nowMs = options.nowMs ?? Date.now();
  const nonce = options.nonce ?? randomInt(0, 0x7fffffff);
  const rnd = options.rnd ?? randomInt(0, 31);
  const [accessId, secret] = anonymousSecureKey(keys.iotVideoAppId + APP_VERSION, Math.floor(nowMs / 1000), rnd);
  const bodyStr = toJson(loginBody(keys, email, password, options.uniqueId, options.loginRegion, accessId, options.language, options.region));
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-iotvideo-anonymous': 'anonymous',
    'x-iotvideo-accessid': accessId,
    'x-iotvideo-nonce': String(nonce),
    'x-iotvideo-timestamp': String(Math.floor((nowMs + 999) / 1000)),
    'x-iotvideo-area': options.area,
    'x-iotvideo-appver': APP_VERSION,
    'x-iotvideo-uniqueid': options.uniqueId,
    'x-iotvideo-appid': keys.iotVideoAppId,
    'x-iotvideo-accesstoken': '',
  };
  const pairs: Record<string, string> = {
    host: LOGIN_HOST,
    'x-iotvideo-accessid': accessId,
    'x-iotvideo-nonce': headers['x-iotvideo-nonce'],
    'x-iotvideo-timestamp': headers['x-iotvideo-timestamp'],
    'x-iotvideo-appid': keys.iotVideoAppId,
    'x-iotvideo-appver': APP_VERSION,
    payload: sha256(bodyStr),
  };
  headers['x-iotvideo-signature'] = signature(pairs, secret);
  return { headers, body: utf8(bodyStr) };
}

export interface DeviceListRequestOptions {
  uniqueId: string;
  region: string;
  language: string;
  lastDeviceId?: number;
  nowMs?: number;
  nonce?: number;
}

/** The signed device-list request of the logged-in account. */
export function buildDeviceListRequest(keys: AppKeys, account: P2PAccount, options: DeviceListRequestOptions): SignedRequest {
  if (!account.accessId || !account.accessToken) throw new Error('login response is missing the access token');
  const nowMs = options.nowMs ?? Date.now();
  const nonce = options.nonce ?? randomInt(0, 0x7fffffff);
  const bodyStr = toJson(deviceListBody(keys, account, options.region, options.language, options.lastDeviceId ?? 0));
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-iotvideo-accessid': account.accessId,
    'x-iotvideo-nonce': String(nonce),
    'x-iotvideo-timestamp': String(Math.floor(nowMs / 1000)),
    'x-iotvideo-area': account.area ?? '',
    'x-iotvideo-accesstoken': account.accessToken,
    'x-iotvideo-appver': APP_VERSION,
    'x-iotvideo-uniqueid': options.uniqueId,
    'x-iotvideo-appid': keys.iotVideoAppId,
  };
  const pairs: Record<string, string> = {
    host: DEVICE_LIST_HOST,
    'x-iotvideo-accessid': account.accessId,
    'x-iotvideo-nonce': headers['x-iotvideo-nonce'],
    'x-iotvideo-timestamp': headers['x-iotvideo-timestamp'],
    payload: sha256(bodyStr),
  };
  headers['x-iotvideo-signature'] = tokenSignature(pairs, account.accessToken);
  return { headers, body: utf8(bodyStr) };
}

/** The login answer as the account of the P2P session; the codes and the session ids are its words. */
export function parseLoginResponse(resp: unknown): P2PAccount {
  const r = resp as { data?: Record<string, unknown>; code?: unknown; msg?: unknown } | null;
  const data = r && typeof r === 'object' ? r.data : undefined;
  if (!data || typeof data !== 'object' || data.userId === undefined || data.userId === null) {
    throw new LoginError(r?.code, r?.msg);
  }
  const rawUid = optStr(data.userId) ?? '';
  const uid = s32((javaInt(rawUid) >>> 0) | 0x80000000);
  return {
    userId: uid,
    sessionId1: javaInt(data.sessionId),
    sessionId2: javaInt(data.sessionId2),
    code1: javaInt(data.vcode1),
    code2: javaInt(data.vcode2),
    cloudUserId: rawUid,
    cloudSessionId: optStr(data.sessionId) ?? '',
    accessId: optStr(data.accessId),
    accessToken: optStr(data.accessToken),
    area: optStr(data.area),
    regRegion: optStr(data.regRegion),
  };
}
