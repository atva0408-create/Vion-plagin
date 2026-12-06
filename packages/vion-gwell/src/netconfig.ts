/**
 * The pairing surface — how a panel meets the network and the account: the QR content the app encodes and
 * scans, the AP-config message, the LAN device list and the discovery broadcast. Ports of the app's netconfig
 * package (QRCode.java, APNetConfig.java, DeviceInfo and NetConfigResult, WiredNetConfig) and of the discovery
 * in ha-gwell-ipcam's api.py; the QR wire is the app's own, quirks and all.
 */
import { createSocket, type Socket } from 'node:dgram';

import { beValue } from './bytes.js';

// ---- the QR net config ----

/** The QR field tags — the QRField annotation values of the app's QRCode. */
export const QR_TAG = {
  WIFI_NAME: 0,
  WIFI_PWD: 1,
  WIFI_ENC_TYPE: 2,
  USER_ID: 3,
  LANGUAGE: 4,
  NET_MATCH_ID: 5,
  TIME_ZONE: 7,
  SHARE_TOKEN: 32,
} as const;

/** The tags in the order the content is built in — the app sorts its fields by them. */
const TAG_ORDER: number[] = [0, 1, 2, 3, 4, 5, 7, 32];

/** The wifi encryption ordinals — NetConfigInfo.EncType. */
export const ENC_TYPE = { OPEN: 0, WEP: 1, WPA: 2 } as const;

/** The language ordinals — NetConfigInfo.Language, NONE first, TraditionalChinese last. */
export const LANGUAGE = {
  NONE: 0,
  ENGLISH: 1,
  CHINESE: 2,
  THAI: 3,
  VIETNAMESE: 4,
  GERMAN: 5,
  KOREAN: 6,
  FRENCH: 7,
  PORTUGUESE: 8,
  ITALIAN: 9,
  RUSSIAN: 10,
  JAPANESE: 11,
  SPANISH: 12,
  POLISH: 13,
  TURKISH: 14,
  PERSIAN: 15,
  INDONESIAN: 16,
  MALAY: 17,
  CZECH: 18,
  SLOVAK: 19,
  DUTCH: 20,
  TRADITIONAL_CHINESE: 21,
} as const;

/** The time zone a QR carries when the caller sets none — NetConfigInfo.DEFAULT_TIME_ZONE. */
export const DEFAULT_TIME_ZONE = 100;

/**
 * The QR net config: every field travels as text — the ordinals of the enums as their strings, the user id as
 * its hex. An absent field stays out of the content; an empty one of a tag ≤ 5 travels as the tag and "00".
 */
export interface QRNetConfig {
  wifiName?: string;
  wifiPassword?: string;
  encType?: string;
  userId?: string;
  language?: string;
  netMatchId?: string;
  timeZone?: string;
  shareToken?: string;
}

function intToHexString(n: number): string {
  if (n >= 16) {
    if (n < 256) return n.toString(16).toUpperCase();
    throw new Error('value must be 0-256');
  }
  return '0' + n.toString(16).toUpperCase();
}

const FIELD_OF_TAG: Record<number, keyof QRNetConfig> = {
  0: 'wifiName',
  1: 'wifiPassword',
  2: 'encType',
  3: 'userId',
  4: 'language',
  5: 'netMatchId',
  7: 'timeZone',
  32: 'shareToken',
};

/**
 * The QR content string of the app: each set field as its tag, the byte length in two upper-case hex digits
 * and the value, in tag order; an empty field of a tag ≤ 5 is the tag and "00", and a longer one never is.
 */
export function buildQRContent(cfg: QRNetConfig): string {
  let out = '';
  for (const tag of TAG_ORDER) {
    const value = cfg[FIELD_OF_TAG[tag]];
    if (value === undefined) continue;
    if (value === '') {
      if (tag <= QR_TAG.NET_MATCH_ID) out += `${tag}${intToHexString(0)}`;
      continue;
    }
    out += `${tag}${intToHexString(Buffer.byteLength(value, 'utf8'))}${value}`;
  }
  return out;
}

/** The QR content bytes: [tag][length:u8][utf8 bytes] per set field — the binary shape analyse() reads. */
export function buildQRContentBytes(cfg: QRNetConfig): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const tag of TAG_ORDER) {
    const value = cfg[FIELD_OF_TAG[tag]];
    if (value === undefined) continue;
    const body = Uint8Array.from(Buffer.from(value, 'utf8'));
    const rec = new Uint8Array(2 + body.length);
    rec[0] = tag;
    rec[1] = body.length;
    rec.set(body, 2);
    parts.push(rec);
  }
  const out = new Uint8Array(parts.reduce((a, c) => a + c.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function assign(out: QRNetConfig, tag: number, value: string): void {
  const key = FIELD_OF_TAG[tag];
  if (key) out[key] = value;
}

/** The bytes back to the config: [tag][length][value] records until one is malformed; unknown tags are dropped. */
export function parseQRContentBytes(bytes: Uint8Array): QRNetConfig {
  const out: QRNetConfig = {};
  let pos = 0;
  for (;;) {
    const rest = bytes.subarray(pos);
    if (rest.length <= 2 || rest[1] === 0 || rest[1] + 2 > rest.length) break;
    assign(out, rest[0], Buffer.from(rest.subarray(2, 2 + rest[1])).toString('utf8'));
    pos += rest[1] + 2;
  }
  return out;
}

/**
 * The string back to the config, with the app's own reading: the tag is the first character minus '0' (so a
 * two-digit tag only parses as its first digit), the length is two hex characters, and the value comes out of
 * the bytes after them — the same byte-for-char quirk the Java side has for non-ASCII content.
 */
export function parseQRContentString(content: string): QRNetConfig {
  const out: QRNetConfig = {};
  let rest = content;
  for (;;) {
    if (!rest.length) break;
    const tag = rest.charCodeAt(0) - 48;
    const len = parseInt(rest.substring(1, 3), 16);
    if (Number.isNaN(len)) break;
    const all = Buffer.from(rest, 'utf8');
    if (all.length < len + 3) break;
    assign(out, tag, all.subarray(3, 3 + len).toString('utf8'));
    const next = all.subarray(3 + len);
    if (!next.length) break;
    rest = next.toString('utf8');
  }
  return out;
}

/** The QR content of the app's NetConfigInfo(wifiName, wifiPassword, encType, userId) constructor. */
export function qrNetConfig(wifiName: string, wifiPassword: string, encType: number, userId: number, extra: Partial<QRNetConfig> = {}): QRNetConfig {
  return {
    wifiName,
    wifiPassword,
    encType: String(encType),
    userId: userId.toString(16).toUpperCase(),
    ...extra,
  };
}

// ---- the AP config ----

/** The AP-config command — BuiltInCmd.AP_NET_CONFIG; its data is the wifi password as bytes. */
export const AP_NET_CONFIG = 6;

export function apNetConfigData(wifiPassword: string): Uint8Array {
  return Uint8Array.from(Buffer.from(wifiPassword, 'utf8'));
}

// ---- the LAN search ----

/** The device the LAN search finds — the app's DeviceInfo; its ip is the int the app keeps, 1023 unknown. */
export interface LanDevice {
  deviceId: number;
  productId: number;
  serialNumber: number;
  version: number;
  macAddr: string;
  tencentId: string;
  hadOwner: boolean;
  apConfig: boolean;
  qrCodeConfig: boolean;
  ip: number;
}

export const NET_CONFIG_STATUS = { FAILED: 0, WAITING: 1 } as const;

/** The result of a net config run — NetConfigResult of the app. */
export interface NetConfigResult {
  devId: string | null;
  status: number;
  token: string | null;
}

// ---- the discovery ----

/** The port of the discovery broadcast and the lengths of its request and reply. */
export const DISCOVERY_PORT = 25143;
export const SEARCH_REQUEST_LEN = 1024;
export const SEARCH_REPLY_LEN = 96;
/** The port a discovered device is spoken to on — the LAN protocol's. */
export const LAN_PORT = 51880;
const CONTACT_ID_OFFSET = 16;

/** A device the discovery found: its host and the contact id it carries. */
export interface DiscoveredDevice {
  host: string;
  port: number;
  contactId: number;
}

/** The discovery request: 1024 bytes whose first words are big-endian 1, 0 and 0x1C — the app's own header. */
export function buildSearchRequest(): Uint8Array {
  const out = new Uint8Array(SEARCH_REQUEST_LEN);
  out[3] = 1;
  out[15] = 0x1c;
  return out;
}

/** A discovery reply: the marker 2 at offset 0, 96 bytes long, the contact id a big-endian word at 16. */
export function parseSearchReply(data: Uint8Array, host: string): DiscoveredDevice | null {
  if (data.length !== SEARCH_REPLY_LEN) return null;
  if (beValue(data.subarray(0, 4)) !== 2n) return null;
  return { host, port: LAN_PORT, contactId: Number(beValue(data.subarray(CONTACT_ID_OFFSET, CONTACT_ID_OFFSET + 4)) & 0xffffffffn) };
}

export interface LanDiscoveryOptions {
  broadcastIp?: string;
  port?: number;
  timeoutMs?: number;
  bindPort?: number;
}

/**
 * The LAN discovery: one broadcast round — the request goes out on 25143, the replies come back until the
 * timeout, and the devices are keyed by host. The content of the request beyond its header is unknown to the
 * protocol's own documentation; the cameras answer it with the 96-byte reply and nothing else asks for more.
 */
export class LanDiscovery {
  private readonly broadcastIp: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly bindPort: number | undefined;

  constructor(options: LanDiscoveryOptions = {}) {
    this.broadcastIp = options.broadcastIp ?? '255.255.255.255';
    this.port = options.port ?? DISCOVERY_PORT;
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.bindPort = options.bindPort;
  }

  async discover(): Promise<DiscoveredDevice[]> {
    const socket: Socket = createSocket('udp4');
    await new Promise<void>((res, rej) => {
      socket.once('error', rej);
      socket.bind(this.bindPort ?? 0, () => res());
    });
    socket.setBroadcast(true);
    const request = buildSearchRequest();
    socket.send(request, 0, request.length, this.port, this.broadcastIp);
    const found = new Map<string, DiscoveredDevice>();
    const deadline = Date.now() + this.timeoutMs;
    const stop = Symbol();
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const reply = await new Promise<{ data: Uint8Array; host: string } | typeof stop>((resolve) => {
        const timer = setTimeout(() => resolve(stop), left);
        socket.once('message', (msg: Buffer, rinfo) => {
          clearTimeout(timer);
          resolve({ data: Uint8Array.from(msg), host: rinfo.address });
        });
      });
      if (reply === stop) break;
      const device = parseSearchReply(reply.data, reply.host);
      if (device) found.set(device.host, device);
    }
    await new Promise<void>((res) => socket.close(() => res()));
    return [...found.values()];
  }
}

// ---- the pairing manager ----

/**
 * The pairing manager's surface — DevNetConfigMgr of the app: the LAN search (the LanDiscovery above, which
 * is its searchLanDevs) and the device subscription that binds a found device to the account. The
 * subscription is the native's (nSubscribeDevice): a token and a device id in, an integer result out.
 */

/** The net-match token the QR or AP pairing produces — NetMatchTokenResult of the app. */
export interface NetMatchTokenResult {
  token: string;
}

/** The subscription's answer — the integer nSubscribeDevice returns; 0 binds the device to the account. */
export interface SubscribeResult {
  code: number;
}

// ---- the sound-wave and BLE pairing ----

/**
 * The smart-link (sound-wave) pairing — SmartlinkNetConfig.startSmartLink of the app. Its Java side is
 * empty: the sound-wave protocol is the native's, and the SDK carries the shape — the ssid and the password
 * the device pairs over sound.
 */
export interface SmartLinkConfig {
  ssid: string;
  password: string;
}

/** A device the BLE scan finds — BLENetConfig of the app; its scan, connect and disconnect are native too. */
export interface BleDevice {
  name: string;
  mac: string;
  rssi: number;
}
