/**
 * The extended device commands — everything the panel answers with a command byte above 0x4f: the SD card and
 * its format, the GPIO expander, the sensor switches, the PTZ presets, the alarm centre, the device language,
 * the defence workgroups and area names, the FTP configuration, the video quality, the lock, the AP-mode wifi,
 * the NVR and its IPC list, the fisheye family, the focus/zoom, and the messages and custom commands a client
 * sends to the device. Every layout is the one P2PHandler builds and vRetExtenedCmd reads back — the Java side
 * of the same Android library that produced settings.ts; where a reply stays opaque there, it travels as raw.
 */
import { putU16, putU32, u16, u32 } from './bytes.js';
import { strAt } from './settings.js';

// ---- the command bytes (the first byte of the MESG payload, both directions) ----

export const EXT_SD_INFO = 80;
export const EXT_SD_FORMAT = 81;
export const EXT_DEFENCE_SWITCH_GET = 82;
export const EXT_DEFENCE_SWITCH_SET = 83;
export const EXT_SENSOR = 84;
export const EXT_PRESET = 88;
export const EXT_ALARM_PRESET = 91;
export const EXT_GPIO = 95;
export const EXT_GPIO_REPLY = 96;
export const EXT_ALARM_CENTRE_GET = 100;
export const EXT_ALARM_CENTRE_SET = 101;
export const EXT_ALARM_CENTRE_REPLY = 102;
export const EXT_IP_CONFIG = 105;
export const EXT_DELETE_ALARM_ID = 127;
export const EXT_DELETE_ALARM_ID_REPLY = 128;
export const EXT_NVR_IPC_LIST = 129;
export const EXT_NVR_IPC_LIST_REPLY = 130;
export const EXT_NVR_INFO = 131;
export const EXT_NVR_INFO_REPLY = 132;
export const EXT_FISHEYE_DATA = 149;
export const EXT_FISHEYE_DATA2 = 221;
export const EXT_GPIO_STATUS_SET = 180;
export const EXT_GPIO_STATUS_SET_REPLY = 181;
export const EXT_GPIO_STATUS_GET = 185;
export const EXT_GPIO_STATUS_GET_REPLY = 186;
export const EXT_LANGUAGE_GET = 211;
export const EXT_LANGUAGE_SET = 212;
export const EXT_LANGUAGE_REPLY = 213;
export const EXT_WORKGROUP_GET = 214;
export const EXT_WORKGROUP_SET = 215;
export const EXT_WORKGROUP_REPLY = 214;
export const EXT_AREA_NAME_GET = 223;
export const EXT_AREA_NAME_SET = 223;
export const EXT_AREA_NAME_REPLY = 223;
export const EXT_PIR_GET = 223;
export const EXT_PIR_SET = 223;
export const EXT_VIDEO_COLOR_GET = 223;
export const EXT_VIDEO_COLOR_SET = 223;
export const EXT_FTP_GET = 225;
export const EXT_FTP_SET = 226;
export const EXT_FTP_REPLY = 227;
export const EXT_FISHEYE_INFO_GET = 228;
export const EXT_FISHEYE_INFO_SET = 229;
export const EXT_FISHEYE_INFO_REPLY = 230;
export const EXT_FOCUS_ZOOM = 224;
export const EXT_VIDEO_QUALITY_GET = 240;
export const EXT_VIDEO_QUALITY_SET = 239;
export const EXT_VIDEO_QUALITY_REPLY = 241;
export const EXT_AP_WIFI_GET = 242;
export const EXT_AP_WIFI_GET_REPLY = 243;
export const EXT_AP_STA_SET = 244;
export const EXT_AP_STA_SET_REPLY = 245;
export const EXT_LOCK_GET = 247;
export const EXT_LOCK_SET = 246;
export const EXT_LOCK_REPLY = 248;

/** The message to the device's friends — payload[0] 5, the same byte the panel's messages arrive with. */
export const CMD_SEND_MESSAGE = 5;
/** The custom command to the device — payload[0] 0x1b, answered with 0x1c. */
export const CMD_SEND_CUSTOM = 0x1b;

function padded(size: number, fill: (i: number) => number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, i) => fill(i));
}

// ---- the builders ----

/** The SD card info request: [80,0,0,0]. */
export function buildSdInfo(): Uint8Array {
  return Uint8Array.from([EXT_SD_INFO, 0, 0, 0]);
}

/** The SD format request: [81,0,0,0,sdId]. */
export function buildSdFormat(sdId: number): Uint8Array {
  return Uint8Array.from([EXT_SD_FORMAT, 0, 0, 0, sdId & 0xff]);
}

/** The defence-area-switch request: [82,0,8]. */
export function buildDefenceSwitchGet(): Uint8Array {
  return Uint8Array.from([EXT_DEFENCE_SWITCH_GET, 0, 8]);
}

/** The defence-area-switch set: [83,0,state,1,group:u32,item:u32]. */
export function buildDefenceSwitchSet(state: number, group: number, item: number): Uint8Array {
  const out = new Uint8Array(12);
  out[0] = EXT_DEFENCE_SWITCH_SET;
  out[2] = state;
  out[3] = 1;
  putU32(out, 4, group >>> 0);
  putU32(out, 8, item >>> 0);
  return out;
}

/** The sensor-switches request: [84,option] — option 1 reads the list, 0 the set result (as the app sends it). */
export function buildSensorSwitches(option: number): Uint8Array {
  return Uint8Array.from([EXT_SENSOR, option, 0, 0]);
}

/** The GPIO set request: [95,0,group,pin,count] then up to 8 values as words — the 37-byte buffer. */
export function buildGpioSet(group: number, pin: number, values: readonly number[]): Uint8Array {
  const out = new Uint8Array(37);
  const n = Math.min(8, values.length);
  out[0] = EXT_GPIO;
  out[2] = group;
  out[3] = pin;
  out[4] = n;
  for (let i = 0; i < n; i++) putU32(out, 5 + 4 * i, values[i] >>> 0);
  return out;
}

/** The GPIO get request: [95,0,group,pin,0xff] — the 0xff asks the device for the pin's state. */
export function buildGpioGet(group: number, pin: number): Uint8Array {
  return Uint8Array.from([EXT_GPIO, 0, group, pin, 0xff]);
}

/**
 * The door-open pulse: the 17-byte pattern the app's setGPIO1_0 sends on the doorbell's open button —
 * GPIO 1.0, three values (-15, 6000, -112), the lock relay's pulse. The device answers with the GPIO reply.
 */
export function buildDoorOpen(): Uint8Array {
  return Uint8Array.from([EXT_GPIO, 0, 1, 0, 3, 0xf1, 0xff, 0xff, 0xff, 0x70, 0x17, 0x00, 0x00, 0x90, 0xe8, 0xff, 0xff]);
}

/** The GPIO output-level request: [180,0,10:u16,keepTime:u32,level,id] — level 2 sets high, 1 low. */
export function buildGpioStatusSet(id: number, level: number, keepTimeMs: number): Uint8Array {
  const out = new Uint8Array(10);
  out[0] = EXT_GPIO_STATUS_SET;
  putU16(out, 2, 10);
  putU32(out, 4, keepTimeMs >>> 0);
  out[8] = level ? 2 : 1;
  out[9] = id;
  return out;
}

/** The GPIO status get request: [185]. */
export function buildGpioStatusGet(): Uint8Array {
  return Uint8Array.from([EXT_GPIO_STATUS_GET]);
}

/** The alarm-centre get request: [100,0,0,20]. */
export function buildAlarmCentreGet(): Uint8Array {
  return Uint8Array.from([EXT_ALARM_CENTRE_GET, 0, 0, 20]);
}

/** The alarm-centre set: [101,0,0,20,state,0,0,0,ip(4, network order),port:u32,userId:u32]. */
export function buildAlarmCentreSet(state: number, ip: string, port: number, userId: number): Uint8Array {
  const octets = ip.split('.').map((o) => Number(o) & 0xff);
  const out = new Uint8Array(20);
  out[0] = EXT_ALARM_CENTRE_SET;
  out[3] = 20;
  out[4] = state;
  out[8] = octets[3] ?? 0;
  out[9] = octets[2] ?? 0;
  out[10] = octets[1] ?? 0;
  out[11] = octets[0] ?? 0;
  putU32(out, 12, port >>> 0);
  putU32(out, 16, userId >>> 0);
  return out;
}

/** The alarm-id delete request: [127,0,0,16@3,1@8] — the same shape the doorbell receive uses, plus its 1@12. */
export function buildDeleteAlarmId(): Uint8Array {
  const out = new Uint8Array(16);
  out[0] = 0x7f;
  out[3] = 16;
  out[8] = 1;
  return out;
}

/** The doorbell-receive request: the delete shape with the flag at 12 — the app tells the device to ring. */
export function buildSetReceiveDoorbell(): Uint8Array {
  const out = new Uint8Array(16);
  out[0] = 0x7f;
  out[3] = 16;
  out[8] = 1;
  out[12] = 1;
  return out;
}

/** The NVR IPC-list request: [129] over a 20-byte buffer. */
export function buildNvrIpcList(): Uint8Array {
  return padded(20, (i) => (i === 0 ? EXT_NVR_IPC_LIST : 0));
}

/** The NVR info request: [131] over a 94-byte buffer. */
export function buildNvrInfo(): Uint8Array {
  return padded(94, (i) => (i === 0 ? EXT_NVR_INFO : 0));
}

/** The language get request: [211] over 7 bytes. */
export function buildLanguageGet(): Uint8Array {
  return padded(7, (i) => (i === 0 ? EXT_LANGUAGE_GET : 0));
}

/** The language set request: [212,0,0,0,0,index@5] over 7 bytes. */
export function buildLanguageSet(index: number): Uint8Array {
  const out = padded(7, () => 0);
  out[0] = EXT_LANGUAGE_SET;
  out[5] = index & 0xff;
  return out;
}

/** The defence-workgroup get request: [214,0] over 64 bytes. */
export function buildWorkgroupGet(): Uint8Array {
  return padded(64, (i) => (i === 0 ? EXT_WORKGROUP_GET : 0));
}

/** The defence-workgroup set: [215,0,count:u16,data@4...] over 64 bytes, up to 10 groups and 60 bytes. */
export function buildWorkgroupSet(data: Uint8Array): Uint8Array {
  const out = padded(64, () => 0);
  out[0] = EXT_WORKGROUP_SET;
  const count = Math.min(10, Math.floor(data.length / 6));
  putU16(out, 2, count);
  out.set(data.subarray(0, Math.min(data.length, 60)), 4);
  return out;
}

/** The defence-area-name get request: [223,2,option] over 20 bytes. */
export function buildAreaNameGet(option: number): Uint8Array {
  const out = padded(20, () => 0);
  out[0] = EXT_AREA_NAME_GET;
  out[1] = 2;
  out[2] = option;
  return out;
}

/** The defence-area-name set: [223,4,0,structVersion,group,item,1,name@7] over 23 bytes, the name ≤16. */
export function buildAreaNameSet(structVersion: number, group: number, item: number, name: string): Uint8Array {
  const out = new Uint8Array(23);
  out[0] = EXT_AREA_NAME_SET;
  out[1] = 4;
  out[3] = structVersion;
  out[4] = group;
  out[5] = item;
  out[6] = 1;
  const bytes = Uint8Array.from(Buffer.from(name.slice(0, 16), 'utf8'));
  out.set(bytes, 7);
  return out;
}

/** The PIR-light get request: [223,8,option] over 13 bytes. */
export function buildPirGet(option: number): Uint8Array {
  const out = padded(13, () => 0);
  out[0] = EXT_PIR_GET;
  out[1] = 8;
  out[2] = option;
  return out;
}

/** The PIR-light set: [223,6,?, ?,the 9-byte schedule@4] over 13 bytes. */
export function buildPirSet(schedule: Uint8Array): Uint8Array {
  const out = padded(13, () => 0);
  out[0] = EXT_PIR_SET;
  out[1] = 6;
  out.set(schedule.subarray(0, 9), 4);
  return out;
}

/** The video-colour (day/night) get request: [223,15,0,0,0]. */
export function buildVideoColorGet(): Uint8Array {
  return Uint8Array.from([EXT_VIDEO_COLOR_GET, 15, 0, 0, 0]);
}

/** The video-colour set: [223,14,0,0,value]. */
export function buildVideoColorSet(value: number): Uint8Array {
  return Uint8Array.from([EXT_VIDEO_COLOR_SET, 14, 0, 0, value & 0xff]);
}

/** The FTP get request: [225,0] over 102 bytes. */
export function buildFtpGet(): Uint8Array {
  return padded(102, (i) => (i === 0 ? EXT_FTP_GET : 0));
}

/** The FTP set: [226,0,host@2(32),user@34(32),pass@66(32),port:u16@98,flag:u16@100]. */
export function buildFtpSet(host: string, user: string, pass: string, port: number, flag: number): Uint8Array {
  const out = padded(102, () => 0);
  out[0] = EXT_FTP_SET;
  out.set(Uint8Array.from(Buffer.from(host.slice(0, 32), 'utf8')), 2);
  out.set(Uint8Array.from(Buffer.from(user.slice(0, 32), 'utf8')), 34);
  out.set(Uint8Array.from(Buffer.from(pass.slice(0, 32), 'utf8')), 66);
  putU16(out, 98, port);
  putU16(out, 100, flag);
  return out;
}

/** The fisheye-info get request: [228] over 68 bytes. */
export function buildFisheyeInfoGet(): Uint8Array {
  return padded(68, (i) => (i === 0 ? EXT_FISHEYE_INFO_GET : 0));
}

/** The fisheye-info set: [229,preview@2(32),record@34(32),pos:u16@66] over 68 bytes. */
export function buildFisheyeInfoSet(preview: string, record: string, pos: number): Uint8Array {
  const out = padded(68, () => 0);
  out[0] = EXT_FISHEYE_INFO_SET;
  out.set(Uint8Array.from(Buffer.from(preview.slice(0, 32), 'utf8')), 2);
  out.set(Uint8Array.from(Buffer.from(record.slice(0, 32), 'utf8')), 34);
  putU16(out, 66, pos);
  return out;
}

/** The focus/zoom get request: [224] over 4 bytes. */
export function buildFocusZoomGet(): Uint8Array {
  return padded(4, (i) => (i === 0 ? EXT_FOCUS_ZOOM : 0));
}

/** The focus/zoom set: [224,1,0,value]. */
export function buildFocusZoomSet(value: number): Uint8Array {
  return Uint8Array.from([EXT_FOCUS_ZOOM, 1, 0, value & 0xff]);
}

/** The video-quality get request: [240] over 6 bytes. */
export function buildVideoQualityGet(): Uint8Array {
  return padded(6, (i) => (i === 0 ? EXT_VIDEO_QUALITY_GET : 0));
}

/** The video-quality set: [239,0,level:u32] over 6 bytes. */
export function buildVideoQualitySet(level: number): Uint8Array {
  const out = padded(6, () => 0);
  out[0] = EXT_VIDEO_QUALITY_SET;
  putU32(out, 2, level >>> 0);
  return out;
}

/** The AP-mode wifi-setting get request: [242] over 6 bytes. */
export function buildApWifiGet(): Uint8Array {
  return padded(6, (i) => (i === 0 ? EXT_AP_WIFI_GET : 0));
}

/** The AP-mode STA wifi set: [244,enc:u32,ssid@6(128),pass@134(128)] over 262 bytes. */
export function buildApStaWifiSet(encryption: number, ssid: string, pass: string): Uint8Array {
  const out = padded(262, () => 0);
  out[0] = EXT_AP_STA_SET;
  putU32(out, 2, encryption >>> 0);
  out.set(Uint8Array.from(Buffer.from(ssid.slice(0, 128), 'utf8')), 6);
  out.set(Uint8Array.from(Buffer.from(pass.slice(0, 128), 'utf8')), 134);
  return out;
}

/** The lock get request: [247] over 6 bytes. */
export function buildLockGet(): Uint8Array {
  return padded(6, (i) => (i === 0 ? EXT_LOCK_GET : 0));
}

/** The lock set: [246,option,info@2(4)]. */
export function buildLockSet(option: number, info: Uint8Array): Uint8Array {
  const out = padded(6, () => 0);
  out[0] = EXT_LOCK_SET;
  out[1] = option;
  out.set(info.subarray(0, 4), 2);
  return out;
}

/** The preset motor request: the 7-byte blob the app fills ([88|91|50, ...]). */
export function buildPreset(cmd: number, blob: Uint8Array): Uint8Array {
  const out = padded(7, () => 0);
  out[0] = cmd;
  out.set(blob.subarray(0, 6), 1);
  return out;
}

/** The IP-config request: the 8-byte blob the app fills. */
export function buildIpConfig(blob: Uint8Array): Uint8Array {
  const out = padded(8, () => 0);
  out.set(blob.subarray(0, 8), 0);
  return out;
}

/** The camera-control request: the 68-byte zero-padded control block. */
export function buildControlCamera(block: Uint8Array): Uint8Array {
  const out = padded(68, () => 0);
  out.set(block.subarray(0, 68), 0);
  return out;
}

/** The message to the device: [5,0,len:u16,text] — the friends-message shape fgSendMessageToFriends builds. */
export function buildMessage(text: string): Uint8Array {
  const body = Uint8Array.from(Buffer.from(text, 'utf8'));
  const out = new Uint8Array(4 + body.length);
  out[0] = CMD_SEND_MESSAGE;
  putU16(out, 2, body.length);
  out.set(body, 4);
  return out;
}

/** The custom command to the device: [0x1b,0,len:u16,bytes] — answered with 0x1c. */
export function buildCustomCommand(text: string | Uint8Array): Uint8Array {
  const body = typeof text === 'string' ? Uint8Array.from(Buffer.from(text, 'utf8')) : text;
  const out = new Uint8Array(4 + body.length);
  out[0] = CMD_SEND_CUSTOM;
  putU16(out, 2, body.length);
  out.set(body, 4);
  return out;
}

// ---- the parsers ----

/** The SD card answer: [80] — 82 at byte 1 means no card; otherwise the type byte, the totals and the frees. */
export interface SdInfo {
  present: boolean;
  kind?: number;
  disks?: number;
  total?: number;
  free?: number;
  usbTotal?: number;
  usbFree?: number;
}

export function parseSdInfo(p: Uint8Array): SdInfo {
  if (p[0] !== EXT_SD_INFO) throw new Error('not an SD-info reply');
  if (p[1] === 82) return { present: false };
  const out: SdInfo = { present: true, kind: p[4], disks: u16(p, 2) };
  if (p.length >= 21) {
    out.total = Number(readLe64(p, 5));
    out.free = Number(readLe64(p, 13));
    if ((out.disks ?? 0) > 1 && p[21] === 0 && p.length >= 38) {
      out.usbTotal = Number(readLe64(p, 22));
      out.usbFree = Number(readLe64(p, 30));
    }
  }
  return out;
}

function readLe64(p: Uint8Array, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(p[off + i] ?? 0);
  return v;
}

/** The GPIO answer: [96] — byte 1 of 0 is the set result, otherwise the pin state at byte 4. */
export function parseGpioReply(p: Uint8Array): { mode: 'set' | 'get'; value: number } {
  if (p[0] !== EXT_GPIO_REPLY) throw new Error('not a GPIO reply');
  return p[1] === 0 ? { mode: 'set', value: p[1] } : { mode: 'get', value: p[4] };
}

/** The sensor answer: [84] — op 1 carries one byte per 8 sensor slots, MSB first. */
export function parseSensorReply(p: Uint8Array): { op: number; switches: number[] } {
  if (p[0] !== EXT_SENSOR) throw new Error('not a sensor reply');
  const op = p[1];
  const switches: number[] = [];
  for (let i = 4; i < p.length; i++) {
    const b = p[i];
    for (let bit = 7; bit >= 0; bit--) switches.push((b >> bit) & 1);
  }
  return { op, switches };
}

/** The alarm-centre answer: [102] — the state, the IP in network order, the port and the user id. */
export interface AlarmCentreReply {
  state: number;
  ip: string;
  port: number;
  userId: string;
}

export function parseAlarmCentreReply(p: Uint8Array): AlarmCentreReply {
  if (p[0] !== EXT_ALARM_CENTRE_REPLY) throw new Error('not an alarm-centre reply');
  const ip = `${p[11]}.${p[10]}.${p[9]}.${p[8]}`;
  return { state: p[4], ip, port: u32(p, 12), userId: `0x${u32(p, 16).toString(16).toUpperCase()}` };
}

/** The language answer: [213] — the result, how many languages and which one is on. */
export interface LanguageReply {
  result: number;
  count: number;
  current: number;
  languages: number[];
}

export function parseLanguageReply(p: Uint8Array): LanguageReply {
  if (p[0] !== EXT_LANGUAGE_REPLY) throw new Error('not a language reply');
  const count = p[4];
  const languages: number[] = [];
  for (let i = 0; i < count; i++) languages.push(p[6 + i] ?? 0);
  return { result: p[1], count, current: p[5], languages };
}

/** The NVR IPC-list answer: [130] — the count and the comma-separated names. */
export function parseNvrIpcListReply(p: Uint8Array): { count: number; names: string[] } {
  if (p[0] !== EXT_NVR_IPC_LIST_REPLY) throw new Error('not an NVR IPC-list reply');
  const count = u32(p, 2);
  const blob = strAt(p, 6, 512);
  return { count, names: blob ? blob.split(',') : [] };
}

/** The focus/zoom answer: [224] — byte 1 of 0 carries the two positions, 1 the set result. */
export function parseFocusZoomReply(p: Uint8Array): { mode: 'get' | 'set'; a: number; b: number } {
  if (p[0] !== EXT_FOCUS_ZOOM) throw new Error('not a focus/zoom reply');
  return p[1] === 0 ? { mode: 'get', a: p[2], b: p[3] } : { mode: 'set', a: p[2], b: p[3] };
}

/** The alarm-id delete answer: [128] — the result and the device's own byte. */
export function parseDeleteAlarmIdReply(p: Uint8Array): { result: number; flag: number } {
  if (p[0] !== EXT_DELETE_ALARM_ID_REPLY) throw new Error('not a delete-alarm-id reply');
  return { result: p[1], flag: p[8] ?? 0 };
}

/**
 * The extended-command demux: what a panel push or a query answer means by its first byte. The replies this
 * file does not name travel as raw, the way the app hands its own listeners an opaque block.
 */
export type ExtendedReply =
  | { kind: 'sd'; info: SdInfo }
  | { kind: 'sdFormat'; result: number }
  | { kind: 'gpio'; reply: { mode: 'set' | 'get'; value: number } }
  | { kind: 'sensor'; reply: { op: number; switches: number[] } }
  | { kind: 'alarmCentre'; reply: AlarmCentreReply }
  | { kind: 'language'; reply: LanguageReply }
  | { kind: 'nvrIpcList'; reply: { count: number; names: string[] } }
  | { kind: 'focusZoom'; reply: { mode: 'get' | 'set'; a: number; b: number } }
  | { kind: 'deleteAlarmId'; reply: { result: number; flag: number } }
  | { kind: 'raw'; cmd: number; payload: Uint8Array };

export function demuxExtended(payload: Uint8Array): ExtendedReply {
  switch (payload[0]) {
    case EXT_SD_INFO:
      return { kind: 'sd', info: parseSdInfo(payload) };
    case EXT_SD_FORMAT:
      return { kind: 'sdFormat', result: payload[1] };
    case EXT_GPIO_REPLY:
      return { kind: 'gpio', reply: parseGpioReply(payload) };
    case EXT_SENSOR:
      return { kind: 'sensor', reply: parseSensorReply(payload) };
    case EXT_ALARM_CENTRE_REPLY:
      return { kind: 'alarmCentre', reply: parseAlarmCentreReply(payload) };
    case EXT_LANGUAGE_REPLY:
      return { kind: 'language', reply: parseLanguageReply(payload) };
    case EXT_NVR_IPC_LIST_REPLY:
      return { kind: 'nvrIpcList', reply: parseNvrIpcListReply(payload) };
    case EXT_FOCUS_ZOOM:
      return { kind: 'focusZoom', reply: parseFocusZoomReply(payload) };
    case EXT_DELETE_ALARM_ID_REPLY:
      return { kind: 'deleteAlarmId', reply: parseDeleteAlarmIdReply(payload) };
    default:
      return { kind: 'raw', cmd: payload[0], payload };
  }
}
