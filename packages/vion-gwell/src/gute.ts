/**
 * The gute frame — the 24-byte header every P2P packet carries, its checksum, and the device messages inside it:
 * the record and day lists of the panel's SD card. A port of the `gwell` package's gute.py (ha-yoosee, MIT).
 */
import type { RC5 } from './crypto.js';
import { guteDecrypt, guteEncrypt } from './crypto.js';
import { putU16, putU32, u16, u32 } from './bytes.js';

export const MAGIC = 0x7f;
export const HEADER_LEN = 0x18;
export const SUBTYPE_MESG = 0x27;

export const OPT_MODE_MASK = 0x03;
export const OPT_DATA = 0x04;
export const OPT_ACK = 0x10;
export const OPT_RESP = 0x20;

export const MODE_PLAIN = 0;
export const MODE_STATIC = 1;
export const MODE_SESSION = 2;

/** The sum of the header's five words, the checksum's own word left out — as the firmware computes it. */
export function checksum(frame: Uint8Array): number {
  return (u32(frame, 0) + u32(frame, 4) + u32(frame, 8) + u32(frame, 12) + u32(frame, 20)) >>> 0;
}

export interface GuteHeader {
  subtype: number;
  /** the length of the whole frame, header included */
  length: number;
  senderId: number;
  w2: number;
  frameId: number;
  checksum: number;
  opt: number;
  optTail: Uint8Array;
  magic: number;
}

export function parseHeader(plain: Uint8Array): GuteHeader {
  if (plain.length < HEADER_LEN) throw new Error('gute frame shorter than its header');
  return {
    subtype: plain[1],
    length: u16(plain, 2),
    senderId: u32(plain, 4),
    w2: u32(plain, 8),
    frameId: u32(plain, 0x0c),
    checksum: u32(plain, 0x10),
    opt: plain[0x14],
    optTail: Uint8Array.from(plain.subarray(0x15, 0x18)),
    magic: plain[0],
  };
}

export interface GuteFrame {
  header: GuteHeader;
  body: Uint8Array;
  /** null when the frame's own kind carries no checksum to check (the responses) */
  checksumOk: boolean | null;
}

/** Decrypts a wire frame (mode 0 passes through) and parses its header; the body is everything past it. */
export function decodeFrame(frame: Uint8Array, sessionKey: RC5 | null = null): GuteFrame {
  const plain = guteDecrypt(frame, sessionKey);
  const header = parseHeader(plain);
  const checked = !(plain[0x14] & OPT_RESP);
  return {
    header,
    body: plain.slice(HEADER_LEN),
    checksumOk: checked ? u32(plain, 0x10) === checksum(plain) : null,
  };
}

export interface PlainFrameOptions {
  senderId: number;
  frameId: number;
  opt?: number;
  optTail?: Uint8Array;
  w2?: number;
  chk?: number;
  magic?: number;
}

/** The header plus the body in the clear; the checksum covers the header bytes as they stand. */
export function buildPlainFrame(subtype: number, body: Uint8Array, options: PlainFrameOptions): Uint8Array {
  const optTail = options.optTail ?? new Uint8Array(3);
  if (optTail.length !== 3) throw new Error('opt_tail must be 3 bytes');
  const total = HEADER_LEN + body.length;
  if (total > 0xffff) throw new Error('gute frame too long');
  const f = new Uint8Array(total);
  f.set(body, HEADER_LEN);
  f[0] = options.magic ?? MAGIC;
  f[1] = subtype;
  putU16(f, 2, total);
  putU32(f, 4, options.senderId);
  putU32(f, 8, options.w2 ?? 0);
  putU32(f, 0x0c, options.frameId);
  f[0x14] = options.opt ?? OPT_DATA | MODE_STATIC;
  f.set(optTail, 0x15);
  putU32(f, 0x10, options.chk ?? checksum(f));
  return f;
}

export function buildFrame(subtype: number, body: Uint8Array, options: PlainFrameOptions, sessionKey: RC5 | null = null): Uint8Array {
  return guteEncrypt(buildPlainFrame(subtype, body, options), sessionKey);
}

// ---- the device messages (MESG) ----

export const MESG_ENVELOPE_LEN = 20;
export const MESG_REPLY_HEADER_LEN = 16;

export interface MesgEnvelope {
  devId: number;
  password: number;
  msgId: number;
  flag: number;
  length: number;
}

export function buildMesg(devId: number, passwordInt: number, msgId: number, payload: Uint8Array, flag = 0): Uint8Array {
  const out = new Uint8Array(MESG_ENVELOPE_LEN + payload.length);
  putU32(out, 0, devId);
  putU32(out, 4, passwordInt);
  putU32(out, 8, msgId);
  putU32(out, 12, flag);
  putU32(out, 16, payload.length);
  out.set(payload, MESG_ENVELOPE_LEN);
  return out;
}

export function parseMesg(body: Uint8Array): { envelope: MesgEnvelope; payload: Uint8Array } {
  if (body.length < MESG_ENVELOPE_LEN) throw new Error('MESG body shorter than its envelope');
  const envelope: MesgEnvelope = {
    devId: u32(body, 0),
    password: u32(body, 4),
    msgId: u32(body, 8),
    flag: u32(body, 12),
    length: u32(body, 16),
  };
  return { envelope, payload: body.slice(MESG_ENVELOPE_LEN, MESG_ENVELOPE_LEN + envelope.length) };
}

export interface MesgReplyHeader {
  destId: number;
  devId: number;
  flag: number;
  msgId: number;
}

export function parseMesgReply(body: Uint8Array): { header: MesgReplyHeader; rest: Uint8Array } {
  if (body.length < MESG_REPLY_HEADER_LEN + 4) throw new Error('MESG reply too short');
  const header: MesgReplyHeader = {
    destId: u32(body, 0),
    devId: u32(body, 4),
    flag: u32(body, 8),
    msgId: u32(body, 12),
  };
  return { header, rest: body.slice(MESG_REPLY_HEADER_LEN) };
}

// ---- the record and day lists ----

export const CMD_RECORD_LIST = 3;
export const CMD_RECORD_LIST_REPLY = 4;
export const SUBCMD_RECORD_LIST = 1;
export const CMD_DAY_LIST = 0xfa;
export const DAY_LIST_VERSION = 24;
export const DAY_LIST_SLOTS = 5;
export const DESCRIPTOR_LEN = 8;
export const DESCRIPTOR_MONTH_FLAGS = 0x10;

/** The record-list query: the two command bytes, a zero word, then the two wall-clock times, year as a short. */
export function buildRecordListRequest(start: Date, end: Date): Uint8Array {
  const out = new Uint8Array(16);
  out[0] = CMD_RECORD_LIST;
  out[1] = SUBCMD_RECORD_LIST;
  putU16(out, 2, 0);
  putU16(out, 4, start.getFullYear());
  out[6] = start.getMonth() + 1;
  out[7] = start.getDate();
  out[8] = start.getHours();
  out[9] = start.getMinutes();
  putU16(out, 10, end.getFullYear());
  out[12] = end.getMonth() + 1;
  out[13] = end.getDate();
  out[14] = end.getHours();
  out[15] = end.getMinutes();
  return out;
}

export function parseRecordListRequest(payload: Uint8Array): { start: Date; end: Date } {
  if (payload[0] !== CMD_RECORD_LIST) throw new Error('not a record-list request');
  return {
    start: new Date(u16(payload, 4), payload[6] - 1, payload[7], payload[8], payload[9]),
    end: new Date(u16(payload, 10), payload[12] - 1, payload[13], payload[14], payload[15]),
  };
}

export interface Recording {
  start: Date;
  duration: number;
  recType: string;
  descriptor: Uint8Array;
}

export interface RecordList {
  subCmd: number;
  option: number;
  recordings: Recording[];
}

export function buildDescriptor(start: Date, recType = 'A', monthFlags = DESCRIPTOR_MONTH_FLAGS): Uint8Array {
  const out = new Uint8Array(DESCRIPTOR_LEN);
  putU16(out, 0, start.getFullYear());
  out[2] = ((start.getMonth() + 1) & 0x0f) | monthFlags;
  out[3] = start.getDate();
  out[4] = start.getHours();
  out[5] = start.getMinutes();
  out[6] = start.getSeconds();
  out[7] = recType.charCodeAt(0);
  return out;
}

export function parseDescriptor(desc: Uint8Array): { start: Date; recType: string } {
  if (desc.length !== DESCRIPTOR_LEN) throw new Error('descriptor must be 8 bytes');
  const start = new Date(u16(desc, 0), (desc[2] & 0x0f) - 1, desc[3], desc[4], desc[5], desc[6]);
  return { start, recType: String.fromCharCode(desc[7]) };
}

/** The reply of the record-list query: the count, then the entries, then the durations when the flags say so. */
export function parseRecordListReply(payload: Uint8Array): RecordList {
  if (payload.length < 4 || payload[0] !== CMD_RECORD_LIST_REPLY) throw new Error('not a record-list reply');
  const n = payload[3];
  if (payload.length < 4 + 10 * n) throw new Error('record-list reply truncated');
  const recordings: Recording[] = [];
  for (let i = 0; i < n; i++) {
    const descriptor = payload.slice(4 + 8 * i, 12 + 8 * i);
    const { start, recType } = parseDescriptor(descriptor);
    const duration = u16(payload, 4 + 8 * n + 2 * i);
    recordings.push({ start, duration, recType, descriptor });
  }
  return { subCmd: payload[1], option: payload[2], recordings };
}

export function buildDayListRequest(day: Date, searchDays: number, version = DAY_LIST_VERSION): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = CMD_DAY_LIST;
  out[1] = version;
  out[2] = 0;
  out[3] = searchDays;
  putU16(out, 4, day.getFullYear());
  out[6] = day.getMonth() + 1;
  out[7] = day.getDate();
  return out;
}

export interface DayList {
  subCmd: number;
  option: number;
  days: Date[];
}

export function parseDayListReply(payload: Uint8Array): DayList {
  if (payload.length < 4 || payload[0] !== CMD_DAY_LIST) throw new Error('not a day-list reply');
  const n = payload[3];
  if (payload.length < 4 + 4 * n) throw new Error('day-list reply truncated');
  const days: Date[] = [];
  for (let i = 0; i < n; i++) days.push(new Date(u16(payload, 4 + 4 * i), payload[6 + 4 * i] - 1, payload[7 + 4 * i]));
  return { subCmd: payload[1], option: payload[2], days };
}
