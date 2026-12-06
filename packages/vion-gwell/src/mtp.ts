/**
 * MTP — the media transport protocol on top of KCP: the 4-byte record header, the 48-byte stream control the
 * call opens and closes streams with, and the 28-byte user-data blocks the playback file switches carry.
 * A port of the `gwell` package's mtp.py (ha-yoosee, MIT); the record crypt is the crypto.ts one — the RC5
 * key travels in the record's own first words.
 */
import { putU16, putU32, u16, u32 } from './bytes.js';
import { mtpDecrypt, mtpEncrypt } from './crypto.js';

export const MTP_HEADER_LEN = 4;
export const TYPE_STREAM_CONTROL = 3;
export const TYPE_AV = 4;
export const FLAG_ENCRYPTED = 0x01;

export interface MtpRecord {
  type: number;
  flag: number;
  body: Uint8Array;
}

export function isEncrypted(rec: MtpRecord): boolean {
  return Boolean(rec.flag & FLAG_ENCRYPTED);
}

/** One record on the wire: the header plus the body, encrypted when the flag says so. */
export function buildRecord(rtype: number, body: Uint8Array, flag = 0): Uint8Array {
  const n = MTP_HEADER_LEN + body.length;
  if (n > 0xffff) throw new Error('MTP record too long');
  const head = new Uint8Array(4);
  head[0] = rtype;
  head[1] = flag;
  putU16(head, 2, n);
  return mtpEncrypt(Uint8Array.from([...head, ...body]));
}

export function parseRecord(data: Uint8Array): MtpRecord {
  if (data.length < MTP_HEADER_LEN) throw new Error('MTP record shorter than its header');
  const n = u16(data, 2);
  if (n < MTP_HEADER_LEN || n > data.length) throw new Error('MTP record length mismatch');
  const plain = mtpDecrypt(data.slice(0, n));
  return { type: plain[0], flag: plain[1], body: plain.slice(MTP_HEADER_LEN, n) };
}

/** Splits a stream of records into the whole ones and the bytes of the one still arriving. */
export function splitRecords(buf: Uint8Array): { records: MtpRecord[]; rest: Uint8Array } {
  const out: MtpRecord[] = [];
  let pos = 0;
  while (pos + MTP_HEADER_LEN <= buf.length) {
    const n = u16(buf, pos + 2);
    if (n < MTP_HEADER_LEN) throw new Error('MTP record length below header size');
    if (pos + n > buf.length) break;
    out.push(parseRecord(buf.subarray(pos, pos + n)));
    pos += n;
  }
  return { records: out, rest: buf.slice(pos) };
}

export function userDataFlag(nonce: number): number {
  return ((nonce & 0x0f) << 4) | FLAG_ENCRYPTED;
}

export const STREAM_CONTROL_LEN = 48;

export const SC_START = 1;
export const SC_ACCEPT = 2;
export const SC_CLOSE = 4;
export const SC_READY = 6;

export const CALL_LIVE = 1;
export const CALL_PLAYBACK = 2;

export const SC_OPEN_WORD = 0x01010101;

export interface StreamControl {
  sessionId: number;
  subCmd: number;
  callType: number;
  word10: number;
  param: Uint8Array;
  passwordEnc: number;
  word08: number;
  tail: Uint8Array;
}

/** The 48-byte stream-control body: five words, the 8-byte param, the password word, the 16-byte tail. */
export function buildStreamControl(
  sessionId: number,
  subCmd: number,
  callType: number,
  param: Uint8Array,
  passwordEnc: number,
  word10 = SC_OPEN_WORD,
  word08 = 0,
  tail: Uint8Array = new Uint8Array(16),
): Uint8Array {
  if (param.length !== 8 || tail.length !== 16) throw new Error('param must be 8 bytes, tail 16 bytes');
  const out = new Uint8Array(STREAM_CONTROL_LEN);
  putU32(out, 0, sessionId);
  putU32(out, 4, subCmd);
  putU32(out, 8, word08);
  putU32(out, 12, callType);
  putU32(out, 16, word10);
  out.set(param, 20);
  putU32(out, 28, passwordEnc);
  out.set(tail, 32);
  return out;
}

export function parseStreamControl(body: Uint8Array): StreamControl {
  if (body.length !== STREAM_CONTROL_LEN) throw new Error('stream-control body must be 48 bytes');
  return {
    sessionId: u32(body, 0),
    subCmd: u32(body, 4),
    word08: u32(body, 8),
    callType: u32(body, 12),
    word10: u32(body, 16),
    param: body.slice(20, 28),
    passwordEnc: u32(body, 28),
    tail: body.slice(32, 48),
  };
}

/** The stream-definition levels: low, high, SD — the panel's own three. */
export const DEF_LD = 0;
export const DEF_HD = 1;
export const DEF_SD = 2;

/** The 8-byte param of a live stream: the definition and its zero. */
export function liveParam(definition: number = DEF_HD): Uint8Array {
  const out = new Uint8Array(8);
  putU32(out, 0, definition);
  return out;
}

export const USER_DATA_MAGIC = Uint8Array.from([0xff, 0xff, 0xff, 0x88]);
export const USER_DATA_LEN = 28;
export const USER_DATA_PAYLOAD_LEN = 20;

export const CHANNEL_PLAYBACK = 3;
export const SUBCMD_SWITCH_FILE = 9;

export interface UserData {
  builder: number;
  channel: number;
  subCmd: number;
  payload: Uint8Array;
  reserved: number;
}

export function buildUserData(channel: number, subCmd: number, payload: Uint8Array, builder = 2): Uint8Array {
  if (payload.length > USER_DATA_PAYLOAD_LEN) throw new Error('user-data payload is at most 20 bytes');
  const out = new Uint8Array(USER_DATA_LEN);
  out.set(USER_DATA_MAGIC, 0);
  out[4] = 0;
  out[5] = builder;
  out[6] = channel;
  out[7] = subCmd;
  out.set(payload, 8);
  return out;
}

export function parseUserData(body: Uint8Array): UserData {
  if (body.length < USER_DATA_LEN) throw new Error('user-data block too short');
  for (let i = 0; i < 4; i++) if (body[i] !== USER_DATA_MAGIC[i]) throw new Error('not a user-data block');
  return {
    builder: body[5],
    channel: body[6],
    subCmd: body[7],
    payload: body.slice(8, USER_DATA_LEN),
    reserved: body[4],
  };
}

/** The playback file switch: the 8-byte descriptor and the offset in seconds. */
export function buildSwitchFile(descriptor: Uint8Array, offsetS = 0): Uint8Array {
  if (descriptor.length !== 8) throw new Error('descriptor must be 8 bytes');
  const payload = new Uint8Array(12);
  payload.set(descriptor, 0);
  putU32(payload, 8, offsetS);
  return buildUserData(CHANNEL_PLAYBACK, SUBCMD_SWITCH_FILE, payload);
}

export function parseSwitchFile(ud: UserData): { descriptor: Uint8Array; offsetS: number } {
  if (ud.channel !== CHANNEL_PLAYBACK || ud.subCmd !== SUBCMD_SWITCH_FILE) throw new Error('not a switch-file user-data block');
  return { descriptor: ud.payload.slice(0, 8), offsetS: u32(ud.payload, 8) };
}

/** The user data as an AV record — the crypt nonce rides in its flag byte. */
export function buildUserDataRecord(userData: Uint8Array, nonce: number): Uint8Array {
  return buildRecord(TYPE_AV, userData, userDataFlag(nonce));
}
