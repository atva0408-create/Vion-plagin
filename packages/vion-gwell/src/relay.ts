/**
 * The media-path frames of the P2P session: the relay header, the ping/pong that find the way to the panel, and
 * the call parameters the panel answers a call with. A port of the `gwell` package's relay.py (ha-yoosee, MIT).
 */
import type { Endpoint } from './cloud.js';
import { putU16, putU32, u16, u32 } from './bytes.js';

export const F_RELAY = 0x80;
export const F_MTPCTRL = 0x40;
export const F_FWD_MASK = 0x30;
export const F_LOCAL = 0x08;

export const TYPE_DIRECT_DATA = 0x11;
export const TYPE_RELAY_DATA_OUT = 0x12;
export const TYPE_RELAY_DATA_IN = 0x13;
export const TYPE_TCP_CTRL_SELF = 0x18;
export const TYPE_DIRECT_CTRL = 0x19;
export const TYPE_RELAY_CTRL_OUT = 0x1a;
export const TYPE_RELAY_CTRL_IN = 0x1b;
export const TYPE_RELAY_CTRL2_OUT = 0x1c;

export const MAX_FRAME = 2047;
const CHECK_WORDS = 12;

function rotl16(x: number, r: number): number {
  r &= 15;
  return r ? ((x << r) | (x >>> (16 - r))) & 0xffff : x & 0xffff;
}

/** The 16-bit check of a relay frame: the first two words folded through every 16-bit word from byte 4. */
export function checkValue(frame: Uint8Array): number {
  let x = frame[0] | (frame[1] << 8);
  const n = frame.length;
  for (let j = 0; j < CHECK_WORDS; j++) {
    const o = 4 + 2 * j;
    let v = 0;
    if (o + 2 <= n) v = u16(frame, o);
    else if (o < n) v = frame[o];
    x ^= rotl16(v, j);
  }
  return x & 0xffff;
}

export function checkOk(frame: Uint8Array): boolean {
  return frame.length >= 4 && u16(frame, 2) === checkValue(frame);
}

export const frameType = (frame: Uint8Array): number => frame[0] >> 3;

export function frameLength(hdr: Uint8Array): number {
  return ((hdr[1] << 3) | (hdr[0] & 7)) & 0xfff;
}

export const isForwarded = (frame: Uint8Array): boolean => Boolean(frame[0] & F_FWD_MASK);
export const headerLen = (frame: Uint8Array): number => (isForwarded(frame) ? 12 : 4);

export interface RelayFrame {
  ftype: number;
  destId: number | null;
  payload: Uint8Array;
  checkOk: boolean;
}

export const isCtrl = (f: RelayFrame): boolean => Boolean((f.ftype << 3) & F_MTPCTRL);

export function buildRelayFrame(ftype: number, payload: Uint8Array, destId: number | null = null): Uint8Array {
  const fwd = ((ftype << 3) & F_FWD_MASK) !== 0;
  if (fwd !== (destId !== null)) throw new Error('forwarded frame types need a destination id, direct ones must not have one');
  const n = 4 + (fwd ? 8 : 0) + payload.length;
  if (n > MAX_FRAME) throw new Error('relay frame too long');
  const f = new Uint8Array(n);
  f[0] = ((ftype << 3) & 0xf8) | (n & 7);
  f[1] = n >> 3;
  if (fwd && destId !== null) {
    const d = BigInt(destId >>> 0);
    for (let i = 0; i < 8; i++) f[4 + i] = Number((d >> BigInt(8 * i)) & 0xffn);
  }
  f.set(payload, fwd ? 12 : 4);
  putU16(f, 2, checkValue(f));
  return f;
}

export function parseRelayFrame(frame: Uint8Array): RelayFrame {
  if (frame.length < 4 || !(frame[0] & F_RELAY)) throw new Error('not a relay frame');
  const n = frameLength(frame);
  if (n !== frame.length) throw new Error('relay frame length mismatch');
  if (isForwarded(frame)) {
    if (n < 12) throw new Error('forwarded relay frame too short');
    let dest = 0n;
    for (let i = 7; i >= 0; i--) dest = (dest << 8n) | BigInt(frame[4 + i]);
    return { ftype: frameType(frame), destId: Number(dest), payload: frame.slice(12), checkOk: checkOk(frame) };
  }
  return { ftype: frameType(frame), destId: null, payload: frame.slice(4), checkOk: checkOk(frame) };
}

/** Splits a stream of relay frames into the frames whole in it, and the bytes of the one still arriving. */
export function splitStream(buf: Uint8Array): { frames: Uint8Array[]; rest: Uint8Array } {
  const out: Uint8Array[] = [];
  let j = 0;
  while (j + 4 <= buf.length) {
    const ln = frameLength(buf.subarray(j, j + 2));
    if (ln < 4) throw new Error('relay stream desynchronised');
    if (j + ln > buf.length) break;
    out.push(buf.slice(j, j + ln));
    j += ln;
  }
  return { frames: out, rest: buf.slice(j) };
}

export const PING_LEN = 0x44;
export const PING = 1;
export const PONG = 2;
export const MTU_PROBE_SIZE = 1400;

export interface Ping {
  sub: number;
  linkId: number;
  srcId: number;
  dstId: number;
  counter: number;
  clockMs: number;
  directFlag: number;
  probeSize: number;
  rtt: number;
  sideTag: number;
  startClock: number;
  tail: number;
}

export const isPing = (p: Ping): boolean => p.sub === PING;

function le64(b: Uint8Array, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]);
  return v;
}

function putLe64(f: Uint8Array, off: number, v: bigint): void {
  for (let i = 0; i < 8; i++) f[off + i] = Number((v >> BigInt(8 * i)) & 0xffn);
}

export function buildPing(p: Ping): Uint8Array {
  // '<BBHIIQQIQ8xIIHHII': the eight zero bytes sit between the probe size and the start clock
  const f = new Uint8Array(PING_LEN);
  f[1] = p.sub;
  putU16(f, 2, PING_LEN);
  putU32(f, 4, p.linkId);
  putU32(f, 8, p.sub === PING ? 1 : 0);
  putLe64(f, 12, BigInt(p.srcId));
  putLe64(f, 20, BigInt(p.dstId));
  putU32(f, 28, p.counter);
  putLe64(f, 32, BigInt(Math.floor(p.clockMs)) & 0xffffffffffffffffn);
  putU32(f, 48, p.directFlag);
  putU32(f, 52, p.probeSize);
  putU16(f, 56, p.rtt & 0xffff);
  putU16(f, 58, p.sideTag & 0xffff);
  putU32(f, 60, p.startClock);
  putU32(f, 64, p.tail);
  return f;
}

export function parsePing(inner: Uint8Array): Ping | null {
  if (inner.length < PING_LEN || inner[0] !== 0 || (inner[1] !== PING && inner[1] !== PONG)) return null;
  if (u16(inner, 2) !== PING_LEN) return null;
  return {
    sub: inner[1],
    linkId: u32(inner, 4),
    srcId: Number(le64(inner, 12) & 0xffffffffn),
    dstId: Number(le64(inner, 20) & 0xffffffffn),
    counter: u32(inner, 28),
    clockMs: Number(le64(inner, 32)),
    directFlag: u32(inner, 48),
    probeSize: u32(inner, 52),
    rtt: u16(inner, 56),
    sideTag: u16(inner, 58),
    startClock: u32(inner, 60),
    tail: u32(inner, 64),
  };
}

export function pongFor(ping: Ping, srcId: number, relayed: boolean): Ping {
  return {
    sub: PONG,
    linkId: ping.linkId,
    srcId,
    dstId: ping.srcId,
    counter: ping.counter,
    clockMs: ping.clockMs,
    directFlag: 0,
    probeSize: relayed ? PING_LEN : 0,
    rtt: 0,
    sideTag: 0,
    startClock: 0,
    tail: 0,
  };
}

export interface RelayServer {
  serverId: number;
  endpoint: Endpoint;
}

export interface CallParams {
  linkId: number;
  callerId: number;
  calleeId: number;
  callerPublic: Endpoint;
  calleePublic: Endpoint;
  relays: RelayServer[];
}

export const mediaConv = (cp: CallParams): number => cp.linkId & 0x7fffffff;
export const controlConv = (cp: CallParams): number => (cp.linkId | 0x80000000) >>> 0;

function endpointAt(body: Uint8Array, off: number): Endpoint {
  return { host: `${body[off + 4]}.${body[off + 5]}.${body[off + 6]}.${body[off + 7]}`, port: (body[off] << 8) | body[off + 1] };
}

/** The panel's answer to a call: the two public ends and the relay table, from byte 0x50 on. */
export function parseCallParams(body: Uint8Array): CallParams {
  if (body.length < 0x50) throw new Error('call parameter body too short');
  const n = u16(body, 0x4e);
  if (body.length < 0x50 + 16 * n) throw new Error('relay table truncated');
  const relays: RelayServer[] = [];
  for (let i = 0; i < n; i++) {
    const o = 0x50 + 16 * i;
    relays.push({
      serverId: u32(body, o),
      endpoint: { host: `${body[o + 12]}.${body[o + 13]}.${body[o + 14]}.${body[o + 15]}`, port: u16(body, o + 10) },
    });
  }
  return {
    linkId: u32(body, 0),
    callerId: Number(le64(body, 4)),
    calleeId: Number(le64(body, 12)),
    callerPublic: endpointAt(body, 0x18),
    calleePublic: endpointAt(body, 0x34),
    relays,
  };
}
