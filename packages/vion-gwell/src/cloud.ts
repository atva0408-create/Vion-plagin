/**
 * The P2P layer of Gwell: the account's session bytes, the codec of gute frames, and every request the client sends
 * to meet a panel — the server list, the detect, the certify with its key exchange, the heartbeat, the init info,
 * the friend query, the calling and the device messages. A port of the `gwell` package's cloud.py (ha-yoosee, MIT).
 */
import { randomFillSync } from 'node:crypto';

import { RC5, guteDecrypt, guteEncrypt } from './crypto.js';
import { HEADER_LEN, MODE_SESSION, MODE_STATIC, OPT_ACK, OPT_RESP, buildPlainFrame, checksum, parseHeader } from './gute.js';
import { pkcs1V15Encrypt } from './rsa.js';
import { putU16, putU32, u16, u32 } from './bytes.js';

const M = 0xffffffff;

export const ST_DETECT = 0x01;
export const ST_DETECT_RESP = 0x02;
export const ST_CERTIFY = 0x03;
export const ST_CERTIFY_RESP = 0x04;
export const ST_UPDATE_KEY = 0x05;
export const ST_UPDATE_KEY_RESP = 0x06;
export const ST_HEARTBEAT = 0x21;
export const ST_HEARTBEAT_RESP = 0x22;
export const ST_CALL_PARAMS = 0x24;
export const ST_CALLING = 0x25;
export const ST_MESG = 0x27;
export const ST_MESG_ACK = 0x28;
export const ST_LISTSRV = 0x2b;
export const ST_LISTSRV_RESP = 0x2c;
export const ST_QUERY_FRIENDS = 0x2d;
export const ST_QUERY_FRIENDS_RESP = 0x2e;
export const ST_SRV_FORWARD = 0x3a;
export const ST_INIT_INFO = 0x81;

export const PROC_NONE = 0;
export const PROC_ACK = 1;
export const PROC_RESP = 2;
export const PROC_BOTH = 3;

export const LISTSRV_PORT = 51701;
export const P2P_HOSTS = [
  'p2p1.cloudlinks.cn',
  'p2p2.cloudlinks.cn',
  'p2p3.cloud-links.net',
  'p2p4.cloud-links.net',
  'p2p5.cloudlinks.cn',
  'p2p6.cloudlinks.cn',
  'p2p7.cloudlinks.cn',
  'p2p8.cloudlinks.cn',
  'p2p9.cloudlinks.cn',
  'p2p10.cloudlinks.cn',
];
export const HEARTBEAT_INTERVAL_MS = 50_000;
export const EMPTY_PUBKEY_HASH = 0xd4d79c1a;

export const INIT_INFO_BODY = Uint8Array.from(Buffer.from('2f062e000106030000000000000002000300000000000000000000002500000000000000000000000000000000000000', 'hex'));

export interface Endpoint {
  host: string;
  port: number;
}

/** The account of the P2P session: what the login returns and the frames carry. */
export interface P2PAccount {
  userId: number;
  sessionId1: number;
  sessionId2: number;
  code1: number;
  code2: number;
  cloudUserId: string | null;
  cloudSessionId: string | null;
  accessId: string | null;
  accessToken: string | null;
  area: string | null;
  regRegion: string | null;
}

/** The id the frames sign with: the account's, as its low 32 bits. */
export function termId(account: P2PAccount): number {
  return account.userId >>> 0;
}

export function codeBytes(account: P2PAccount): Uint8Array {
  const out = new Uint8Array(8);
  putU32(out, 0, account.code1);
  putU32(out, 4, account.code2);
  return out;
}

export function sessionBytes(account: P2PAccount): Uint8Array {
  const out = new Uint8Array(8);
  putU32(out, 0, account.sessionId1);
  putU32(out, 4, account.sessionId2);
  return out;
}

export function legacyUserId(account: P2PAccount): string | null {
  if (account.cloudUserId === null) return null;
  const raw = account.cloudUserId;
  if (!raw || !/^-?\d+$/.test(raw)) return raw;
  const n = Number(raw);
  if (!(n >= -(2 ** 31) && n < 2 ** 31)) return raw;
  return '0' + String((n & 0x7fffffff) >>> 0);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** The hash the key material travels with; the firmware's own fold, not a cryptographic one. */
export function materialHash(data: Uint8Array): number {
  let h = 0x4e67c6a7;
  for (const b of data) h = (h ^ (((Math.imul(h, 32) + b + (h >>> 2)) >>> 0) & M)) >>> 0;
  return h >>> 0;
}

export interface Frame {
  subtype: number;
  termId: number;
  frameId: number;
  opt: number;
  b15: number;
  flags: number;
  /** the word at the header's offset 16: the checksum, or the answered frame's id in a response */
  word10: number;
  body: Uint8Array;
  rawPlain: Uint8Array;
}

export const frameMode = (f: Frame): number => f.opt & 3;
export const frameProc = (f: Frame): number => (f.opt >> 2) & 3;
export const isAck = (f: Frame): boolean => Boolean(f.opt & OPT_ACK);
export const isResp = (f: Frame): boolean => Boolean(f.opt & OPT_RESP);

export interface BuildOptions {
  proc: number;
  flags?: number;
  mode?: number;
  frameId?: number;
  trailer?: boolean;
  b15?: number;
  termId?: number;
}

export type Rand = (n: number) => Uint8Array;

export const systemRand: Rand = (n) => randomFillSync(new Uint8Array(n));

/**
 * The frame codec of one session: the id counter, the static or session crypt, and the ack/response bookkeeping
 * the client's sends rely on.
 */
export class GuteCodec {
  private nextId: number;
  mode: number;
  sessionKey: RC5 | null = null;
  material: Uint8Array | null = null;

  constructor(
    readonly account: P2PAccount,
    private readonly rand: Rand = systemRand,
  ) {
    this.nextId = (u32(rand(4), 0) & 0x3fffffff) >>> 0;
    this.mode = MODE_STATIC;
  }

  takeId(): number {
    this.nextId = (this.nextId + 1) >>> 0;
    return this.nextId;
  }

  setSessionKey(material: Uint8Array): void {
    this.material = Uint8Array.from(material);
    this.sessionKey = new RC5(material);
    this.mode = MODE_SESSION;
  }

  private rnd6(): number {
    return this.rand(1)[0] & 0x3f;
  }

  /** Builds a frame: the trailer (the account codes) on the static-mode frames except the certify, and the crypt. */
  build(subtype: number, body: Uint8Array, options: BuildOptions): [number, Uint8Array] {
    const mode = options.mode ?? this.mode;
    const trailer = options.trailer ?? (mode === MODE_STATIC && subtype !== ST_CERTIFY);
    let b = body;
    if (trailer) b = concat(body, codeBytes(this.account));
    const fid = options.frameId ?? this.takeId();
    const b15 = options.b15 ?? (this.rnd6() << 2) | (trailer ? 1 : 0);
    const flags = options.flags ?? 0;
    const plain = buildPlainFrame(subtype, b, {
      senderId: options.termId ?? termId(this.account),
      frameId: fid,
      opt: (mode & 3) | ((options.proc & 3) << 2),
      optTail: Uint8Array.from([b15 & 0xff, flags & 0xff, (flags >> 8) & 0xff]),
    });
    return [fid, guteEncrypt(plain, this.sessionKey)];
  }

  decode(wire: Uint8Array): Frame {
    if (wire.length < HEADER_LEN || wire[0] !== 0x7f) throw new Error('not a gute frame');
    const plain = wire[0x14] & 3 ? guteDecrypt(wire, this.sessionKey) : wire;
    if (!(plain[0x14] & OPT_RESP) && u32(plain, 0x10) !== checksum(plain)) throw new Error('gute checksum mismatch');
    const h = parseHeader(plain);
    return {
      subtype: h.subtype,
      termId: h.senderId,
      frameId: h.frameId,
      opt: h.opt,
      b15: plain[0x15],
      flags: plain[0x16] | (plain[0x17] << 8),
      word10: h.checksum,
      body: plain.slice(HEADER_LEN, h.length),
      rawPlain: plain,
    };
  }

  /** The ack of a frame: its header's own words, the answered id, the result, and the crypt of the mode asked. */
  ack(f: Frame, result = 0): Uint8Array {
    const mode = frameMode(f) === MODE_STATIC ? MODE_STATIC : this.mode;
    const p = new Uint8Array(HEADER_LEN);
    p[0] = 0x7f;
    p[1] = f.subtype;
    putU16(p, 2, HEADER_LEN);
    p.set(f.rawPlain.subarray(4, 12), 4);
    putU32(p, 0x0c, f.frameId);
    const opt = (mode & 3) | OPT_ACK;
    p[0x14] = opt;
    p[0x15] = 0;
    putU16(p, 0x16, result & 0xffff);
    putU32(p, 0x10, checksum(p));
    return guteEncrypt(p, this.sessionKey);
  }

  needsAck(f: Frame): boolean {
    if (isAck(f)) return false;
    return isResp(f) ? frameProc(f) !== PROC_NONE : frameProc(f) === PROC_ACK || frameProc(f) === PROC_BOTH;
  }

  responseTo(f: Frame): number | null {
    return isResp(f) ? f.word10 : null;
  }
}

// ---- the meeting: listsrv, detect, certify, update-key, heartbeat, init-info, query-friends ----

export function buildListsrf(codec: GuteCodec): Uint8Array {
  return codec.build(ST_LISTSRV, new Uint8Array(12), { proc: PROC_NONE, mode: MODE_STATIC, frameId: 0, trailer: false, b15: 0 })[1];
}

/** The server list of the listsrv reply: the count at byte 6, then the endpoints from byte 12, port big-endian. */
export function parseListsrfReply(body: Uint8Array): Endpoint[] {
  if (body.length < 12) throw new Error('listsrv reply too short');
  const n = body[6];
  const out: Endpoint[] = [];
  for (let i = 0; i < n; i++) {
    const o = 12 + 12 * i;
    if (o + 8 > body.length) break;
    out.push({ host: `${body[o]}.${body[o + 1]}.${body[o + 2]}.${body[o + 3]}`, port: (body[o + 4] << 8) | body[o + 5] });
  }
  return out;
}

export function buildDetect(codec: GuteCodec, tickMs: number): [number, Uint8Array] {
  const body = new Uint8Array(8);
  const t = BigInt(tickMs) & 0xffffffffffffffffn;
  for (let i = 0; i < 8; i++) body[i] = Number((t >> BigInt(8 * i)) & 0xffn);
  return codec.build(ST_DETECT, body, { proc: PROC_NONE, mode: MODE_STATIC, trailer: true, b15: 0 });
}

export function parseDetectReply(wire: Uint8Array): number | null {
  if (wire.length < HEADER_LEN + 8 || wire[0] !== 0x7f || wire[1] !== ST_DETECT_RESP) return null;
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(wire[HEADER_LEN + i]);
  return Number(v);
}

export function buildCertify(codec: GuteCodec, pubkeyHash = EMPTY_PUBKEY_HASH): [number, Uint8Array] {
  const body = concat(
    concat(codeBytes(codec.account), sessionBytes(codec.account)),
    (() => {
      const p = new Uint8Array(4);
      putU32(p, 0, pubkeyHash);
      return p;
    })(),
  );
  return codec.build(ST_CERTIFY, body, { proc: PROC_BOTH, mode: MODE_STATIC, flags: 1, trailer: false });
}

export interface CertifyResp {
  result: number;
  token: number;
  bits: number;
  modulus: Uint8Array;
}

export function parseCertifyResp(f: Frame): CertifyResp {
  const b = f.body;
  if (b.length < 8) throw new Error('CertifyResp too short');
  const token = u32(b, 0);
  const klen = u16(b, 4);
  const bits = u16(b, 6);
  if (klen > 128 || b.length < 8 + klen) throw new Error('CertifyResp key truncated');
  return { result: f.flags & 0xffff, token, bits, modulus: b.slice(8, 8 + klen) };
}

export function buildKeyMaterial(account: P2PAccount, startTime: number, now: number): Uint8Array {
  const head = new Uint8Array(16);
  putU32(head, 0, startTime);
  putU32(head, 4, Math.floor(now / 7200));
  putU32(head, 8, termId(account));
  putU32(head, 12, 0);
  return concat(concat(head, codeBytes(account)), new Uint8Array(8));
}

export function buildUpdateKey(codec: GuteCodec, resp: CertifyResp, material: Uint8Array, rand: Rand = systemRand): [number, Uint8Array] {
  const ct = pkcs1V15Encrypt(material, resp.modulus, 3, rand);
  const head = new Uint8Array(10);
  putU32(head, 0, resp.token);
  putU32(head, 4, materialHash(material));
  putU16(head, 8, ct.length);
  return codec.build(ST_UPDATE_KEY, concat(head, ct), { proc: PROC_BOTH, mode: MODE_STATIC, flags: 1 });
}

export function buildHeartbeat(codec: GuteCodec, serverTag: Uint8Array = new Uint8Array(2), netType = 4): [number, Uint8Array] {
  const body = new Uint8Array(20);
  body[1] = serverTag[0] ?? 0;
  body[2] = serverTag[1] ?? 0;
  body[4] = netType & 0xff;
  return codec.build(ST_HEARTBEAT, body, { proc: PROC_RESP });
}

export function buildInitInfo(codec: GuteCodec): [number, Uint8Array] {
  return codec.build(ST_INIT_INFO, INIT_INFO_BODY, { proc: PROC_NONE });
}

export function buildQueryFriends(codec: GuteCodec, devIds: number[]): [number, Uint8Array] {
  const body = new Uint8Array(8 + 8 * devIds.length);
  putU16(body, 6, devIds.length);
  devIds.forEach((d, i) => putU32(body, 8 + 8 * i, d));
  return codec.build(ST_QUERY_FRIENDS, body, { proc: PROC_RESP, flags: 1 });
}

export interface FriendStatus {
  devId: number;
  online: boolean;
  raw: Uint8Array;
}

export function parseQueryFriendsResp(f: Frame): FriendStatus[] {
  const b = f.body;
  if (b.length < 8) return [];
  return [{ devId: u32(b, 0), online: u32(b, 4) !== 0, raw: Uint8Array.from(b) }];
}

// ---- the device: calling and the device messages ----

export function buildCalling(codec: GuteCodec, linkId: number, devId: number, passwordEnc: number | null): [number, Uint8Array] {
  // '<IQQ': the link as a word, then the account's and the device's ids as 64-bit little-endian words
  const body = new Uint8Array(0x78 - HEADER_LEN);
  putU32(body, 0, linkId);
  putU32(body, 4, termId(codec.account));
  putU32(body, 12, devId);
  body[0x2e - HEADER_LEN] |= 1;
  if (passwordEnc !== null) putU32(body, 0x68 - HEADER_LEN, passwordEnc);
  return codec.build(ST_CALLING, body, { proc: PROC_ACK, flags: 2 });
}

export function buildRemoteMsg(codec: GuteCodec, devId: number, msgId: number, passwordInt: number, payload: Uint8Array): [number, Uint8Array] {
  const head = new Uint8Array(16);
  putU32(head, 0, devId);
  putU32(head, 4, termId(codec.account));
  putU16(head, 8, 0);
  putU16(head, 10, 0);
  putU32(head, 12, msgId);
  let flags = 0;
  let body: Uint8Array = head;
  if (passwordInt) {
    const p = new Uint8Array(4);
    putU32(p, 0, passwordInt);
    body = concat(head, p);
    flags = 1;
  }
  return codec.build(ST_MESG, concat(body, payload), { proc: PROC_ACK, flags });
}

export interface RemoteMsg {
  destId: number;
  srcId: number;
  w20: number;
  w22: number;
  msgId: number;
  payload: Uint8Array;
}

export function parseRemoteMsg(f: Frame): RemoteMsg {
  if (f.body.length < 16) throw new Error('MESG body too short');
  return {
    destId: u32(f.body, 0),
    srcId: u32(f.body, 4),
    w20: u16(f.body, 8),
    w22: u16(f.body, 10),
    msgId: u32(f.body, 12),
    payload: f.body.slice(16),
  };
}

export function buildMesgAck(codec: GuteCodec, msg: RemoteMsg, result = 0): [number, Uint8Array] {
  const body = new Uint8Array(20);
  putU32(body, 0, msg.srcId);
  putU32(body, 4, msg.destId);
  putU16(body, 8, msg.w22);
  putU16(body, 10, msg.w20);
  putU32(body, 12, msg.msgId);
  putU32(body, 16, result);
  return codec.build(ST_MESG_ACK, body, { proc: PROC_ACK, termId: msg.destId });
}
