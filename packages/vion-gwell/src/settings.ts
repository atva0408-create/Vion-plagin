/**
 * The panel's settings family — everything the mobile SDKs put behind the device's settings screen, on the same
 * MESG queries the recordings already use. The layouts are the ones the Android p2p-core library builds
 * (libmediaplayer.so, the fg* family) and the ones the Java layer reads back (P2PHandler, MediaPlayer, ISetting
 * of the Yoosee app); the iOS GWP2P SDK names the same settings in its completion blocks. The settings reply is
 * self-describing: [cmd=2][result][count][?][(type:u32, value:u32) × count] — every entry pairs a SETTING_TYPE
 * with its value, so one query answers everything the device supports and the rest simply do not appear.
 *
 * The extended device commands (SD card, GPIO, sensors, presets, alarm centre, language, workgroups, FTP, video
 * quality, lock, AP wifi, NVR, fisheye) live in commands.ts — the same MESG with a command byte above 0x4f.
 */
import { putU16, putU32, u16, u32 } from './bytes.js';

// ---- the command bytes on the wire (MESG payload[0], both directions) ----

/** The settings get: a payload of four zero bytes. */
export const CMD_GET_SETTINGS = 0;
/** The settings set: [1,0,1,0,type:u32,value:u32] — the same cmd answers, entries carry the type back. */
export const CMD_SET_SETTINGS = 1;
/** The settings reply of both: [2][result][count][?][(type,value) × count]. */
export const CMD_SETTINGS_REPLY = 2;
/** The device-time reply of both the get (0x0a) and the set (0x0b). */
export const CMD_GET_TIME = 0x0a;
export const CMD_SET_TIME = 0x0b;
export const CMD_TIME_REPLY = 0x0c;
export const CMD_GET_EMAIL = 0x0d;
export const CMD_SET_EMAIL = 0x0e;
export const CMD_EMAIL_REPLY = 0x0f;
export const CMD_GET_WIFI_LIST = 0x10;
export const CMD_SET_WIFI = 0x11;
export const CMD_WIFI_LIST_REPLY = 0x12;
export const CMD_GET_DEFENCE = 0x13;
export const CMD_SET_DEFENCE = 0x14;
export const CMD_DEFENCE_REPLY = 0x15;
export const CMD_GET_ALARM_ACCOUNTS = 0x16;
export const CMD_SET_ALARM_ACCOUNTS = 0x17;
export const CMD_ALARM_ACCOUNTS_REPLY = 0x18;
export const CMD_INIT_PASSWORD_REPLY = 0x1a;
/** The custom command the panel answers (or the one it pushes): [0x1c][len:u16][bytes]. */
export const CMD_CUSTOM_REPLY = 0x1c;
export const CMD_CHECK_UPDATE = 0x1d;
export const CMD_CHECK_UPDATE_REPLY = 0x1e;
export const CMD_DO_UPDATE = 0x1f;
export const CMD_DO_UPDATE_REPLY = 0x20;
export const CMD_CANCEL_UPDATE = 0x21;
export const CMD_CANCEL_UPDATE_REPLY = 0x22;
export const CMD_GET_VERSION = 0x27;
export const CMD_VERSION_REPLY = 0x28;
/** The alarm the panel pushes with its snapshot times: [9][result][flags][...]. */
export const CMD_ALARM_PUSH = 9;
/** The message the panel pushes: [5][?][len:u16][text]. */
export const CMD_MESSAGE_PUSH = 5;
/** The device telling a command it does not know: [0xff][cmd][size]. */
export const CMD_NOT_SUPPORT = 0xff;

/** The setting types of the reply entries and of every setter — the table P2PConstants.P2P_SETTING carries. */
export const SETTING_TYPE = {
  REMOTE_DEFENCE: 0,
  BUZZER: 1,
  MOTION_DECT: 2,
  RECORD_TYPE: 3,
  REMOTE_RECORD: 4,
  RECORD_PLAN_TIME: 5,
  VIDEO_FORMAT: 8,
  DEVICE_PASSWORD: 9,
  ALARM_ID: 10,
  RECORD_TIME: 11,
  NET_TYPE: 13,
  VOLUME: 14,
  AUTO_UPGRADE: 16,
  IR_ALARM_EN: 17,
  EXTLINE_ALARM_IN: 18,
  EXTLINE_ALARM_OUT: 19,
  TIMEZONE: 20,
  GUEST_PASSWORD: 21,
  IMAGE_REVERSE: 24,
  PRE_RECORD: 25,
  AUDIO_DEVICE_TYPE: 27,
  MOTION_SENS: 28,
  LAMP: 34,
  PRESET_SUPPORT2: 36,
  VISITOR_PWD: 37,
  FOCUS_ZOOM: 38,
  WIFI_WORK_MODE: 39,
  AP_MODE_SUPPORT: 40,
  DEVICE_TYPE: 41,
  FISHEYE_POS: 42,
  DEFENCE_SWITCH: 43,
  LIGHT_CONTROL: 44,
  AUTO_SNAPSHOT: 45,
  PREPOINT_SUPPORT: 46,
  IRLED_SUPPORT: 48,
  LED_TYPE: 49,
  AP_RESTART: 50,
  DEFENCE_FRAG: 51,
  RTSP_PASSWORD: 53,
  RTSP_TYPE: 54,
  RTSP_TYPE_M3: 55,
} as const;

/** The answer codes of the acks — P2PConstants.ACK_RET_TYPE. */
export const ACK = { SUCCESS: 9997, INSUFFICIENT_PERMISSIONS: 9996, NET_ERROR: 9998, PWD_ERROR: 9999 } as const;

/** The volume scale of the app — silent (0) to the loudest (9); the iOS setDeviceVolume range. */
export const VOLUME_MIN = 0;
export const VOLUME_MAX = 9;

/**
 * The buzzer states of the alarm control — the app's own four: silent, then a ring of one, two or three
 * minutes. The app's smart-alert carries the same four as guardParm.soundEn, in seconds: 0, 60, 120, 180.
 */
export const BUZZER = { OFF: 0, ONE_MIN: 1, TWO_MIN: 2, THREE_MIN: 3 } as const;

// ---- the builders ----

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

/** The settings get: four zero bytes, the answer names every setting the device has. */
export function buildGetSettings(): Uint8Array {
  return bytes(0, 0, 0, 0);
}

/**
 * The settings set: [1,0,1,0] then the type and the value as words — the shape fgSeteRobotSettings builds, its
 * trailing buffer bytes are noise the device ignores, so only the meaningful prefix travels.
 */
export function buildSetSetting(type: number, value: number): Uint8Array {
  const out = new Uint8Array(12);
  out[0] = CMD_SET_SETTINGS;
  out[2] = 1;
  putU32(out, 4, type);
  putU32(out, 8, value >>> 0);
  return out;
}

/** The device-time get: [0x0a,0,0,0]. */
export function buildGetTime(): Uint8Array {
  return bytes(CMD_GET_TIME, 0, 0, 0);
}

/**
 * The device-time set: [0x0b,0,0,0] then the year as a word and the four fields as bytes — the packing
 * fgSetRobotDataTime builds, (year, month 1-12, day, hour, minute).
 */
export function buildSetTime(when: { year: number; month: number; day: number; hour: number; minute: number }): Uint8Array {
  const out = new Uint8Array(10);
  out[0] = CMD_SET_TIME;
  putU16(out, 4, when.year);
  out[6] = when.month;
  out[7] = when.day;
  out[8] = when.hour;
  out[9] = when.minute;
  return out;
}

/** The alarm-email get: [0x0d,3]. */
export function buildGetEmail(): Uint8Array {
  return bytes(CMD_GET_EMAIL, 3);
}

/** The alarm-email set: [0x0e,0,len:u16,address,NUL] — the address clamped to 63 bytes like the app clamps it. */
export function buildSetEmail(address: string): Uint8Array {
  const addr = Uint8Array.from(Buffer.from(address.slice(0, 63), 'utf8'));
  const out = new Uint8Array(4 + addr.length + 1);
  out[0] = CMD_SET_EMAIL;
  putU16(out, 2, addr.length);
  out.set(addr, 4);
  return out;
}

/** The wifi-list get: [0x10,0]. */
export function buildGetWifiList(): Uint8Array {
  return bytes(CMD_GET_WIFI_LIST, 0);
}

/**
 * The wifi join: [0x11,0,0,0,type:u32,ssid(≤127),NUL,pass(≤127),NUL] — the 264-byte buffer fgSetNPCWifi fills,
 * the strings NUL-terminated in their fixed slots.
 */
export function buildSetWifi(wifiType: number, ssid: string, pass: string): Uint8Array {
  const out = new Uint8Array(264);
  out[0] = CMD_SET_WIFI;
  out[2] = 0;
  putU32(out, 4, wifiType >>> 0);
  const s = Uint8Array.from(Buffer.from(ssid.slice(0, 127), 'utf8'));
  const p = Uint8Array.from(Buffer.from(pass.slice(0, 127), 'utf8'));
  out.set(s, 8);
  out.set(p, 136);
  return out;
}

/** The defence-state get: [0x13,0]. */
export function buildGetDefence(): Uint8Array {
  return bytes(CMD_GET_DEFENCE, 0);
}

/**
 * The defence-area set: [0x14,0,type,op] then (group:u32, item:u32) pairs — fgSetAlarmCodeStatus; op 1 sets the
 * listed areas, op 0 (DEFENCE_AREA_TYPE_LEARN) is the learn mode the app uses.
 */
export function buildSetDefence(type: number, op: number, areas: readonly [number, number][]): Uint8Array {
  const out = new Uint8Array(4 + 8 * areas.length);
  out[0] = CMD_SET_DEFENCE;
  out[2] = type;
  out[3] = op;
  areas.forEach(([group, item], i) => {
    putU32(out, 4 + 8 * i, group >>> 0);
    putU32(out, 8 + 8 * i, item >>> 0);
  });
  return out;
}

/** The defence-group clear: [0x29,0,0,0,group:u32]. */
export function buildClearDefenceGroup(group: number): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = 0x29;
  putU32(out, 4, group >>> 0);
  return out;
}

/** The alarm-accounts get: [0x16,0]. */
export function buildGetAlarmAccounts(): Uint8Array {
  return bytes(CMD_GET_ALARM_ACCOUNTS, 0);
}

/** The alarm-accounts set: [0x17,0,0,count] then the account ids as words — (count+1)*4 bytes travel. */
export function buildSetAlarmAccounts(ids: readonly number[]): Uint8Array {
  const out = new Uint8Array(4 + 4 * ids.length);
  out[0] = CMD_SET_ALARM_ACCOUNTS;
  out[3] = ids.length;
  ids.forEach((id, i) => putU32(out, 4 + 4 * i, id >>> 0));
  return out;
}

/** The device-version get: [0x27]. */
export function buildGetVersion(): Uint8Array {
  return bytes(CMD_GET_VERSION);
}

/** The update check: [0x1d,0,0,0,1] — the 1 is the check flag fgCheckDeviceUpdate sends. */
export function buildCheckUpdate(): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = CMD_CHECK_UPDATE;
  putU32(out, 4, 1);
  return out;
}

/** The update do: [0x1f]. */
export function buildDoUpdate(): Uint8Array {
  return bytes(CMD_DO_UPDATE);
}

/** The update cancel: [0x21]. */
export function buildCancelUpdate(): Uint8Array {
  return bytes(CMD_CANCEL_UPDATE);
}

// ---- the parsers ----

/** The NUL-terminated string at an offset — the panel's strings are C strings in fixed buffer slots. */
export function strAt(p: Uint8Array, off: number, max = 64): string {
  let end = off;
  while (end < p.length && end < off + max && p[end] !== 0) end++;
  return Buffer.from(p.subarray(off, end)).toString('utf8');
}

/** The settings reply of both the get and the set: the entries as (type, value) pairs. */
export interface SettingsReply {
  result: number;
  entries: { type: number; value: number }[];
}

export function parseSettingsReply(p: Uint8Array): SettingsReply {
  if (p[0] !== CMD_SETTINGS_REPLY) throw new Error('not a settings reply');
  const count = p[2];
  const entries: { type: number; value: number }[] = [];
  for (let i = 0; i < count; i++) {
    const off = 4 + 8 * i;
    if (p.length < off + 8) break;
    entries.push({ type: u32(p, off), value: u32(p, off + 4) });
  }
  return { result: p[1], entries };
}

/** What the device says about itself, by the names the SDKs use; `raw` keeps everything it answered. */
export interface DeviceStatus {
  remoteDefence?: number;
  buzzer?: number;
  motionDetect?: number;
  recordType?: number;
  remoteRecord?: number;
  recordPlanTime?: number;
  videoFormat?: number;
  devicePassword?: number;
  alarmId?: number;
  recordTime?: number;
  netType?: number;
  volume?: number;
  autoUpgrade?: number;
  irAlarm?: number;
  wiredAlarmIn?: number;
  wiredAlarmOut?: number;
  timezone?: number;
  guestPassword?: number;
  imageReverse?: number;
  preRecord?: number;
  audioDeviceType?: number;
  motionSens?: number;
  lamp?: number;
  presetSupport2?: number;
  visitorPwd?: number;
  focusZoom?: number;
  wifiWorkMode?: number;
  apModeSupport?: number;
  deviceTypeMain?: number;
  deviceTypeSub?: number;
  defenceSwitch?: number;
  pirLight?: number;
  autoSnapshot?: number;
  presetSupport?: number;
  irLedSupport?: number;
  ledType?: number;
  defenceFrag?: number;
  rtspType?: number;
  rtspTypeM3?: number;
  /** every answered setting by its raw type number */
  raw: Record<number, number>;
}

const STATUS_NAMES: Record<number, keyof Omit<DeviceStatus, 'raw'>> = {
  0: 'remoteDefence',
  1: 'buzzer',
  2: 'motionDetect',
  3: 'recordType',
  4: 'remoteRecord',
  5: 'recordPlanTime',
  8: 'videoFormat',
  9: 'devicePassword',
  10: 'alarmId',
  11: 'recordTime',
  13: 'netType',
  14: 'volume',
  16: 'autoUpgrade',
  17: 'irAlarm',
  18: 'wiredAlarmIn',
  19: 'wiredAlarmOut',
  20: 'timezone',
  21: 'guestPassword',
  24: 'imageReverse',
  25: 'preRecord',
  27: 'audioDeviceType',
  28: 'motionSens',
  34: 'lamp',
  36: 'presetSupport2',
  37: 'visitorPwd',
  38: 'focusZoom',
  39: 'wifiWorkMode',
  40: 'apModeSupport',
  41: 'deviceTypeMain',
  43: 'defenceSwitch',
  44: 'pirLight',
  45: 'autoSnapshot',
  46: 'presetSupport',
  48: 'irLedSupport',
  49: 'ledType',
  51: 'defenceFrag',
  54: 'rtspType',
  55: 'rtspTypeM3',
};

/** The settings entries as the named status; type 41 carries the device type as main/sub halfwords. */
export function statusFrom(entries: readonly { type: number; value: number }[]): DeviceStatus {
  const status = { raw: {} } as DeviceStatus;
  for (const { type, value } of entries) {
    status.raw[type] = value;
    const name = STATUS_NAMES[type];
    if (name) (status as unknown as Record<string, number | undefined>)[name] = value;
    if (type === SETTING_TYPE.DEVICE_TYPE) {
      const b = [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
      status.deviceTypeMain = b[0] | (b[1] << 8);
      status.deviceTypeSub = b[2] | (b[3] << 8);
    }
  }
  return status;
}

/** getDeviceStatus in one call: the query plus the named parse. */
export function deviceStatusFromReply(p: Uint8Array): DeviceStatus {
  return statusFrom(parseSettingsReply(p).entries);
}

/** The device clock. The reply's year byte is (year − 2048) mod 256 — the firmware's own fold, +48 then +2000. */
export interface DeviceTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function parseTimeReply(p: Uint8Array): DeviceTime & { result: number } {
  if (p[0] !== CMD_TIME_REPLY) throw new Error('not a time reply');
  const yearByte = (p[4] + 48) & 0xff;
  return {
    result: p[1],
    year: yearByte + 2000,
    month: p[6] & 0x3f,
    day: p[7] & 0x3f,
    hour: p[8] & 0x3f,
    minute: p[9] & 0x3f,
  };
}

/** The plan-time word: fromHour<<24 | toHour<<16 | fromMinute<<8 | toMinute — MyUtils.convertPlanTime. */
export function packPlanTime(fromHour: number, fromMinute: number, toHour: number, toMinute: number): number {
  return ((fromHour & 0xff) << 24) | ((toHour & 0xff) << 16) | ((fromMinute & 0xff) << 8) | (toMinute & 0xff);
}

export function parsePlanTime(word: number): { fromHour: number; fromMinute: number; toHour: number; toMinute: number } {
  return {
    fromHour: (word >>> 24) & 0xff,
    fromMinute: (word >>> 8) & 0xff,
    toHour: (word >>> 16) & 0xff,
    toMinute: word & 0xff,
  };
}

/** The alarm email: the address plus, when the device answers with the SMTP block, its fields. */
export interface EmailReply {
  result: number;
  address: string;
  smtp?: { port: number; server: string; user: string; password: string; subject: string; content: string };
}

export function parseEmailReply(p: Uint8Array): EmailReply {
  if (p[0] !== CMD_EMAIL_REPLY) throw new Error('not an email reply');
  const len = u16(p, 2);
  const address = strAt(p, 4, Math.min(len, 200));
  const out: EmailReply = { result: p[1], address };
  if (p.length > 0x1ac) {
    out.smtp = {
      port: u32(p, 0x44),
      server: strAt(p, 0x48, 64),
      user: strAt(p, 0x88, 64),
      password: strAt(p, 0xc8, 64),
      subject: strAt(p, 0x108, 64),
      content: strAt(p, 0x1a8, 128),
    };
  }
  return out;
}

/** The wifi list: the count, the per-AP nibbles (type and strength) and the NUL-separated names. */
export interface WifiListReply {
  result: number;
  currentId: number;
  count: number;
  types: number[];
  strengths: number[];
  names: string[];
}

export function parseWifiListReply(p: Uint8Array): WifiListReply {
  if (p[0] !== CMD_WIFI_LIST_REPLY) throw new Error('not a wifi-list reply');
  const count = p[5];
  const types: number[] = [];
  const strengths: number[] = [];
  for (let i = 0; i < count; i++) {
    const b = p[8 + i] ?? 0;
    types.push((b >> 4) & 0xf);
    strengths.push(b & 0xf);
  }
  // the names travel as one NUL-separated blob — read the whole tail, not up to the first NUL
  const blob = p.length > 0x6c ? Buffer.from(p.subarray(0x6c)).toString('utf8') : '';
  const names = blob ? blob.split('\u0000').filter((n) => n.length > 0) : [];
  return { result: p[1], currentId: u16(p, 2), count, types, strengths, names };
}

/** The defence areas: the key byte and one byte per area, each an 8-bit membership mask. */
export interface DefenceReply {
  result: number;
  count: number;
  key: number;
  areas: number[];
  /** the set-path answer: the group and the item the device confirms */
  group?: number;
  item?: number;
}

export function parseDefenceReply(p: Uint8Array): DefenceReply {
  if (p[0] !== CMD_DEFENCE_REPLY) throw new Error('not a defence reply');
  const count = p[2];
  const areas: number[] = [];
  for (let i = 0; i < count; i++) areas.push(p[4 + i] ?? 0);
  const out: DefenceReply = { result: p[1], count, key: p[3], areas };
  if (count === 0 && p.length >= 8) {
    out.group = p[4];
    out.item = p[8] ?? undefined;
  }
  return out;
}

/** The alarm-account binding: how many the device allows and the accounts it holds. */
export interface AlarmAccountsReply {
  result: number;
  maxCount: number;
  count: number;
  ids: number[];
}

export function parseAlarmAccountsReply(p: Uint8Array): AlarmAccountsReply {
  if (p[0] !== CMD_ALARM_ACCOUNTS_REPLY) throw new Error('not an alarm-accounts reply');
  const count = p[3];
  const ids: number[] = [];
  for (let i = 0; i < count; i++) ids.push(u32(p, 4 + 4 * i));
  return { result: p[1], maxCount: p[2], count, ids };
}

/** "d.c.b.a" out of the version word — the app's own rendering of the little-endian bytes. */
export function versionString(v: number): string {
  const a = v & 0xff;
  const b = (v >>> 8) & 0xff;
  const c = (v >>> 16) & 0xff;
  const d = (v >>> 24) & 0xff;
  return `${d}.${c}.${b}.${a}`;
}

export interface VersionReply {
  result: number;
  cur: number;
  uboot: number;
  kernel: number;
  rootfs: number;
}

export function parseVersionReply(p: Uint8Array): VersionReply {
  if (p[0] !== CMD_VERSION_REPLY) throw new Error('not a version reply');
  return { result: p[1], cur: u32(p, 4), uboot: u32(p, 8), kernel: u32(p, 0xc), rootfs: u32(p, 0x10) };
}

export interface UpdateCheckReply {
  result: number;
  cur: number;
  upg: number;
}

export function parseUpdateCheckReply(p: Uint8Array): UpdateCheckReply {
  if (p[0] !== CMD_CHECK_UPDATE_REPLY) throw new Error('not an update-check reply');
  return { result: p[1], cur: u16(p, 4), upg: u32(p, 6) };
}

export interface UpdateDoReply {
  result: number;
  value: number;
}

export function parseUpdateDoReply(p: Uint8Array): UpdateDoReply {
  if (p[0] !== CMD_DO_UPDATE_REPLY) throw new Error('not an update-do reply');
  return { result: p[1], value: u16(p, 8) };
}

export function parseSimpleResult(p: Uint8Array, cmd: number, what: string): { result: number } {
  if (p[0] !== cmd) throw new Error(`not ${what}`);
  return { result: p[1] };
}

/** The message the panel pushes or answers: the system messages come from srcId 10000. */
export interface MessagePush {
  srcId: number;
  system: boolean;
  text: string;
}

/** The message: [5][?][len:u16][text] — the sender is the MESG's srcId, the payload does not carry it. */
export function parseMessagePush(p: Uint8Array, srcId: number): MessagePush {
  if (p[0] !== CMD_MESSAGE_PUSH) throw new Error('not a message');
  const len = u16(p, 2);
  return { srcId, system: srcId === 0x2710, text: strAt(p, 4, Math.min(len + 1, 300)) };
}

/** The custom command the panel answers: its bytes as they are; srcId from the MESG envelope. */
export function parseCustomCmd(p: Uint8Array, srcId: number): { srcId: number; data: Uint8Array } {
  if (p[0] !== CMD_CUSTOM_REPLY) throw new Error('not a custom command');
  return { srcId, data: p.slice(4) };
}

/**
 * The alarm the panel pushes (cmd 9) — the snapshot times of a motion event. The field offsets are the ones the
 * dispatcher reads: the type at 1, the support flag in bit 0 of 2, the group/item word at 4, the time string at
 * 0x18, the snapshot directory at 0x58, the video path at 0x98, the sensor-name bytes at 0x10..0x17 and the
 * device type word at 0xaa. The split between group, item and capNums inside the word at 4 is the app's own
 * guesswork made concrete in its file naming ("G"+group(2)+item(2)+time+capNums(2)) — verify against the panel.
 */
export interface AlarmPush {
  type: number;
  supportExtern: boolean;
  groupItem: number;
  time: string;
  imageDir: string;
  videoPath: string;
  sensorName: string;
  deviceType: number;
}

export function parseAlarmPush(p: Uint8Array): AlarmPush {
  if (p[0] !== CMD_ALARM_PUSH) throw new Error('not an alarm push');
  return {
    type: p[1],
    supportExtern: (p[2] & 1) !== 0,
    groupItem: u16(p, 4),
    time: strAt(p, 0x18, 32),
    imageDir: strAt(p, 0x58, 128),
    videoPath: strAt(p, 0x98, 128),
    sensorName: strAt(p, 0x10, 8),
    deviceType: u32(p, 0xaa),
  };
}

/**
 * What a panel push is: the demux of the MESG payloads that arrive without a query behind them. `other` keeps
 * anything this file does not name yet, so a consumer never loses a byte.
 */
export type PanelPush =
  | { kind: 'alarm'; push: AlarmPush }
  | { kind: 'message'; message: MessagePush }
  | { kind: 'customCmd'; command: { srcId: number; data: Uint8Array } }
  | { kind: 'notSupport'; cmd: number }
  | { kind: 'settings'; reply: SettingsReply }
  | { kind: 'time'; time: DeviceTime & { result: number } }
  | { kind: 'email'; email: EmailReply }
  | { kind: 'wifiList'; wifi: WifiListReply }
  | { kind: 'defence'; defence: DefenceReply }
  | { kind: 'alarmAccounts'; accounts: AlarmAccountsReply }
  | { kind: 'version'; version: VersionReply }
  | { kind: 'ota'; stage: 'check' | 'do' | 'cancel'; reply: UpdateCheckReply | UpdateDoReply | { result: number } }
  | { kind: 'initPassword'; result: number }
  | { kind: 'other'; payload: Uint8Array };

/** The demux of a pushed MESG payload: payload[0] names it, as everywhere on this wire. */
export function demuxPanelPush(payload: Uint8Array, srcId = 0): PanelPush {
  switch (payload[0]) {
    case CMD_ALARM_PUSH:
      return { kind: 'alarm', push: parseAlarmPush(payload) };
    case CMD_MESSAGE_PUSH:
      return { kind: 'message', message: parseMessagePush(payload, srcId) };
    case CMD_CUSTOM_REPLY:
      return { kind: 'customCmd', command: parseCustomCmd(payload, srcId) };
    case CMD_NOT_SUPPORT:
      return { kind: 'notSupport', cmd: payload[1] };
    case CMD_SETTINGS_REPLY:
      return { kind: 'settings', reply: parseSettingsReply(payload) };
    case CMD_TIME_REPLY:
      return { kind: 'time', time: parseTimeReply(payload) };
    case CMD_EMAIL_REPLY:
      return { kind: 'email', email: parseEmailReply(payload) };
    case CMD_WIFI_LIST_REPLY:
      return { kind: 'wifiList', wifi: parseWifiListReply(payload) };
    case CMD_DEFENCE_REPLY:
      return { kind: 'defence', defence: parseDefenceReply(payload) };
    case CMD_ALARM_ACCOUNTS_REPLY:
      return { kind: 'alarmAccounts', accounts: parseAlarmAccountsReply(payload) };
    case CMD_VERSION_REPLY:
      return { kind: 'version', version: parseVersionReply(payload) };
    case CMD_CHECK_UPDATE_REPLY:
      return { kind: 'ota', stage: 'check', reply: parseUpdateCheckReply(payload) };
    case CMD_DO_UPDATE_REPLY:
      return { kind: 'ota', stage: 'do', reply: parseUpdateDoReply(payload) };
    case CMD_CANCEL_UPDATE_REPLY:
      return { kind: 'ota', stage: 'cancel', reply: parseSimpleResult(payload, CMD_CANCEL_UPDATE_REPLY, 'an update cancel') };
    case CMD_INIT_PASSWORD_REPLY:
      return { kind: 'initPassword', result: parseSimpleResult(payload, CMD_INIT_PASSWORD_REPLY, 'an init-password reply').result };
    default:
      return { kind: 'other', payload };
  }
}
