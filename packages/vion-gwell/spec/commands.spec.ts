// The extended device commands — the byte layouts P2PHandler builds and vRetExtenedCmd reads back.
// Run: npx tsx spec/commands.spec.ts
import assert from 'node:assert/strict';

import { putU32, u32 } from '../src/bytes.js';
import {
  buildAlarmCentreGet,
  buildAlarmCentreSet,
  buildApStaWifiSet,
  buildApWifiGet,
  buildAreaNameGet,
  buildAreaNameSet,
  buildControlCamera,
  buildCustomCommand,
  buildDefenceSwitchGet,
  buildDefenceSwitchSet,
  buildDeleteAlarmId,
  buildDoorOpen,
  buildFocusZoomGet,
  buildFocusZoomSet,
  buildFisheyeInfoGet,
  buildFisheyeInfoSet,
  buildFtpGet,
  buildFtpSet,
  buildGpioGet,
  buildGpioSet,
  buildGpioStatusGet,
  buildGpioStatusSet,
  buildIpConfig,
  buildLanguageGet,
  buildLanguageSet,
  buildLockGet,
  buildLockSet,
  buildMessage,
  buildNvrInfo,
  buildNvrIpcList,
  buildPirGet,
  buildPirSet,
  buildPreset,
  buildSensorSwitches,
  buildSetReceiveDoorbell,
  buildSdFormat,
  buildSdInfo,
  buildVideoColorGet,
  buildVideoColorSet,
  buildVideoQualityGet,
  buildVideoQualitySet,
  buildWorkgroupGet,
  buildWorkgroupSet,
  demuxExtended,
  parseAlarmCentreReply,
  parseDeleteAlarmIdReply,
  parseFocusZoomReply,
  parseGpioReply,
  parseLanguageReply,
  parseNvrIpcListReply,
  parseSensorReply,
  parseSdInfo,
} from '../src/commands.js';
import { runTests, test } from './helpers.js';

const asc = (s: string): number[] => [...Buffer.from(s, 'utf8')];

function writeLe64(p: Uint8Array, off: number, v: bigint): void {
  for (let i = 0; i < 8; i++) p[off + i] = Number((v >> BigInt(8 * i)) & 0xffn);
}

test('the SD card requests carry their bytes', () => {
  assert.deepEqual([...buildSdInfo()], [80, 0, 0, 0]);
  assert.deepEqual([...buildSdFormat(1)], [81, 0, 0, 0, 1]);
});

test('the SD info reply reads no-card, kind and the totals', () => {
  assert.deepEqual(parseSdInfo(Uint8Array.from([80, 82])), { present: false });
  const p = new Uint8Array(38);
  p[0] = 80;
  p[1] = 0;
  p[2] = 1;
  p[3] = 0;
  p[4] = 16;
  writeLe64(p, 5, 128n * 1024n * 1024n * 1024n);
  writeLe64(p, 13, 64n * 1024n * 1024n * 1024n);
  const r = parseSdInfo(p);
  assert.equal(r.present, true);
  assert.equal(r.kind, 16);
  assert.equal(r.disks, 1);
  assert.equal(r.total, 128 * 1024 ** 3);
  assert.equal(r.free, 64 * 1024 ** 3);
});

test('the GPIO requests and replies', () => {
  assert.deepEqual([...buildGpioGet(1, 2)], [95, 0, 1, 2, 0xff]);
  // the doorbell's open button: the app's own 17-byte lock pulse on GPIO 1.0
  assert.deepEqual(
    [...buildDoorOpen()],
    [95, 0, 1, 0, 3, 0xf1, 0xff, 0xff, 0xff, 0x70, 0x17, 0x00, 0x00, 0x90, 0xe8, 0xff, 0xff],
  );
  const set = buildGpioSet(1, 2, [5, 6]);
  assert.equal(set.length, 37);
  assert.equal(set[0], 95);
  assert.equal(set[2], 1);
  assert.equal(set[3], 2);
  assert.equal(set[4], 2);
  assert.equal(u32(set, 5), 5);
  assert.equal(u32(set, 9), 6);
  assert.deepEqual(parseGpioReply(Uint8Array.from([96, 0])), { mode: 'set', value: 0 });
  assert.deepEqual(parseGpioReply(Uint8Array.from([96, 1, 0, 0, 7])), { mode: 'get', value: 7 });
  const st = buildGpioStatusSet(3, 1, 500);
  assert.equal(st[0], 180);
  assert.equal(st[8], 2);
  assert.equal(st[9], 3);
  assert.deepEqual([...buildGpioStatusGet()], [185]);
});

test('the sensor reply reads its bits MSB first', () => {
  const r = parseSensorReply(Uint8Array.from([84, 1, 0, 0, 0b10100000, 0b00001111]));
  assert.equal(r.op, 1);
  assert.deepEqual(r.switches.slice(0, 8), [1, 0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(r.switches.slice(8, 16), [0, 0, 0, 0, 1, 1, 1, 1]);
  assert.deepEqual([...buildSensorSwitches(1)], [84, 1, 0, 0]);
});

test('the alarm centre set round-trips through the reply', () => {
  const p = buildAlarmCentreSet(1, '192.168.1.5', 8080, 0xabcd);
  assert.deepEqual([...p.subarray(0, 12)], [101, 0, 0, 20, 1, 0, 0, 0, 5, 1, 168, 192]);
  assert.equal(p.length, 20);
  p[0] = 102;
  const r = parseAlarmCentreReply(p);
  assert.deepEqual(r, { state: 1, ip: '192.168.1.5', port: 8080, userId: '0xABCD' });
  assert.deepEqual([...buildAlarmCentreGet()], [100, 0, 0, 20]);
});

test('the language requests and reply', () => {
  const g = buildLanguageGet();
  assert.equal(g.length, 7);
  assert.equal(g[0], 211);
  const s = buildLanguageSet(2);
  assert.equal(s[0], 212);
  assert.equal(s[5], 2);
  const p = new Uint8Array(10);
  p[0] = 213;
  p[1] = 1;
  p[4] = 3;
  p[5] = 1;
  p[6] = 0;
  p[7] = 1;
  p[8] = 2;
  assert.deepEqual(parseLanguageReply(p), { result: 1, count: 3, current: 1, languages: [0, 1, 2] });
});

test('the NVR IPC-list reply splits its names', () => {
  const p = new Uint8Array(20);
  p[0] = 130;
  putU32(p, 2, 2);
  p.set(Uint8Array.from(asc('cam1,cam2')), 6);
  assert.deepEqual(parseNvrIpcListReply(p), { count: 2, names: ['cam1', 'cam2'] });
  const g = buildNvrIpcList();
  assert.equal(g[0], 129);
  assert.equal(g.length, 20);
  const i = buildNvrInfo();
  assert.equal(i[0], 131);
  assert.equal(i.length, 94);
});

test('the focus/zoom replies and requests', () => {
  assert.deepEqual(parseFocusZoomReply(Uint8Array.from([224, 0, 3, 7])), { mode: 'get', a: 3, b: 7 });
  assert.deepEqual(parseFocusZoomReply(Uint8Array.from([224, 1, 9, 0])), { mode: 'set', a: 9, b: 0 });
  const g = buildFocusZoomGet();
  assert.equal(g[0], 224);
  assert.equal(g.length, 4);
  assert.deepEqual([...buildFocusZoomSet(5)], [224, 1, 0, 5]);
});

test('the alarm-id delete and the doorbell receive carry their flags', () => {
  const d = buildDeleteAlarmId();
  assert.deepEqual([...d], [127, 0, 0, 16, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  const r = parseDeleteAlarmIdReply(Uint8Array.from([128, 1, 0, 0, 0, 0, 0, 0, 1]));
  assert.deepEqual(r, { result: 1, flag: 1 });
  const b = buildSetReceiveDoorbell();
  assert.equal(b[0], 127);
  assert.equal(b[8], 1);
  assert.equal(b[12], 1);
});

test('the messages and the custom command carry their text', () => {
  assert.deepEqual([...buildMessage('hi')], [5, 0, 2, 0, ...asc('hi')]);
  assert.deepEqual([...buildCustomCommand('x')], [0x1b, 0, 1, 0, ...asc('x')]);
  assert.deepEqual([...buildCustomCommand(Uint8Array.from([1, 2]))], [0x1b, 0, 2, 0, 1, 2]);
});

test('the defence-switch, preset, IP-config and camera-control requests have their shapes', () => {
  assert.deepEqual([...buildDefenceSwitchGet()], [82, 0, 8]);
  const ds = buildDefenceSwitchSet(1, 2, 3);
  assert.equal(ds[0], 83);
  assert.equal(ds[2], 1);
  assert.equal(u32(ds, 4), 2);
  assert.equal(u32(ds, 8), 3);
  const pr = buildPreset(88, Uint8Array.from([1, 2, 3, 4, 5, 6]));
  assert.deepEqual([...pr], [88, 1, 2, 3, 4, 5, 6]);
  const ip = buildIpConfig(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.equal(ip.length, 8);
  assert.equal(ip[7], 8);
  const cc = buildControlCamera(Uint8Array.from([1, 2]));
  assert.equal(cc.length, 68);
  assert.equal(cc[1], 2);
});

test('the FTP, fisheye, workgroup, area-name, PIR and colour requests have their shapes', () => {
  const fg = buildFtpGet();
  assert.equal(fg[0], 225);
  assert.equal(fg.length, 102);
  const fs = buildFtpSet('host', 'user', 'pass', 21, 1);
  assert.equal(fs[0], 226);
  assert.equal(fs.length, 102);
  assert.equal(fs[98], 21);
  assert.equal(fs[100], 1);
  const fi = buildFisheyeInfoGet();
  assert.equal(fi[0], 228);
  assert.equal(fi.length, 68);
  const fis = buildFisheyeInfoSet('prev', 'rec', 2);
  assert.equal(fis[0], 229);
  assert.equal(fis.length, 68);
  assert.equal(u16At(fis, 66), 2);
  const wg = buildWorkgroupGet();
  assert.equal(wg[0], 214);
  assert.equal(wg.length, 64);
  const ws = buildWorkgroupSet(Uint8Array.from(new Array(12).fill(1)));
  assert.equal(ws[0], 215);
  assert.equal(ws.length, 64);
  const an = buildAreaNameGet(0);
  assert.deepEqual([...an.subarray(0, 3)], [223, 2, 0]);
  const ans = buildAreaNameSet(1, 2, 3, 'Door');
  assert.deepEqual([...ans.subarray(0, 8)], [223, 4, 0, 1, 2, 3, 1, ...asc('D')]);
  const pg = buildPirGet(0);
  assert.deepEqual([...pg.subarray(0, 3)], [223, 8, 0]);
  const ps = buildPirSet(Uint8Array.from(new Array(9).fill(2)));
  assert.equal(ps[0], 223);
  assert.equal(ps[1], 6);
  assert.equal(ps[4], 2);
  assert.deepEqual([...buildVideoColorGet()], [223, 15, 0, 0, 0]);
  assert.deepEqual([...buildVideoColorSet(1)], [223, 14, 0, 0, 1]);
});

test('the quality, lock and AP-wifi requests have their shapes', () => {
  const qg = buildVideoQualityGet();
  assert.equal(qg[0], 240);
  assert.equal(qg.length, 6);
  const qs = buildVideoQualitySet(3);
  assert.equal(qs[0], 239);
  assert.equal(u32(qs, 2), 3);
  const lg = buildLockGet();
  assert.deepEqual([...lg], [247, 0, 0, 0, 0, 0]);
  const ls = buildLockSet(1, Uint8Array.from([9]));
  assert.equal(ls[0], 246);
  assert.equal(ls[1], 1);
  assert.equal(ls[2], 9);
  const ag = buildApWifiGet();
  assert.equal(ag[0], 242);
  const as2 = buildApStaWifiSet(0, 'wifi', 'pass');
  assert.equal(as2[0], 244);
  assert.equal(as2.length, 262);
});

test('the extended demux names what it knows and keeps the rest raw', () => {
  assert.equal(demuxExtended(Uint8Array.from([80, 82])).kind, 'sd');
  assert.equal(demuxExtended(Uint8Array.from([81, 9997])).kind, 'sdFormat');
  assert.equal(demuxExtended(Uint8Array.from([96, 1, 0, 0, 3])).kind, 'gpio');
  assert.equal(demuxExtended(Uint8Array.from([84, 1, 0, 0, 1])).kind, 'sensor');
  assert.equal(demuxExtended(Uint8Array.from([102, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).kind, 'alarmCentre');
  assert.equal(demuxExtended(Uint8Array.from([213, 1, 0, 0, 0, 0])).kind, 'language');
  assert.equal(demuxExtended(Uint8Array.from([130, 0, 0, 0, 0, 0, 0])).kind, 'nvrIpcList');
  assert.equal(demuxExtended(Uint8Array.from([224, 0, 1, 2])).kind, 'focusZoom');
  assert.equal(demuxExtended(Uint8Array.from([128, 1])).kind, 'deleteAlarmId');
  const other = demuxExtended(Uint8Array.from([200, 1, 2]));
  assert.equal(other.kind, 'raw');
});

function u16At(p: Uint8Array, off: number): number {
  return p[off] | (p[off + 1] << 8);
}

void runTests();