// The settings family — the byte layouts libmediaplayer.so builds and the Java layer reads back, plus the
// demux of the panel's pushes. Run: npx tsx spec/settings.spec.ts
import assert from 'node:assert/strict';

import { putU16, putU32, u32 } from '../src/bytes.js';
import {
  BUZZER,
  SETTING_TYPE,
  VOLUME_MAX,
  VOLUME_MIN,
  buildCheckUpdate,
  buildClearDefenceGroup,
  buildGetAlarmAccounts,
  buildGetDefence,
  buildGetEmail,
  buildGetSettings,
  buildGetTime,
  buildGetVersion,
  buildGetWifiList,
  buildSetAlarmAccounts,
  buildSetDefence,
  buildSetEmail,
  buildSetSetting,
  buildSetTime,
  buildSetWifi,
  demuxPanelPush,
  deviceStatusFromReply,
  packPlanTime,
  parseAlarmAccountsReply,
  parseAlarmPush,
  parseCustomCmd,
  parseDefenceReply,
  parseEmailReply,
  parseMessagePush,
  parsePlanTime,
  parseSettingsReply,
  parseSimpleResult,
  parseTimeReply,
  parseUpdateCheckReply,
  parseUpdateDoReply,
  parseVersionReply,
  parseWifiListReply,
  statusFrom,
  strAt,
  versionString,
} from '../src/settings.js';
import { runTests, test } from './helpers.js';

const asc = (s: string): number[] => [...Buffer.from(s, 'utf8')];

test('the settings get is four zero bytes and the set carries type and value as words', () => {
  assert.deepEqual([...buildGetSettings()], [0, 0, 0, 0]);
  assert.deepEqual([...buildSetSetting(SETTING_TYPE.VOLUME, 7)], [1, 0, 1, 0, 14, 0, 0, 0, 7, 0, 0, 0]);
  assert.deepEqual([...buildGetTime()], [0x0a, 0, 0, 0]);
  assert.deepEqual([...buildGetEmail()], [0x0d, 3]);
  assert.deepEqual([...buildGetWifiList()], [0x10, 0]);
  assert.deepEqual([...buildGetDefence()], [0x13, 0]);
  assert.deepEqual([...buildGetAlarmAccounts()], [0x16, 0]);
  assert.deepEqual([...buildGetVersion()], [0x27]);
});

test('the buzzer states and the volume scale are the app’s own', () => {
  assert.deepEqual({ ...BUZZER }, { OFF: 0, ONE_MIN: 1, TWO_MIN: 2, THREE_MIN: 3 });
  assert.equal(VOLUME_MIN, 0);
  assert.equal(VOLUME_MAX, 9);
  assert.deepEqual([...buildSetSetting(SETTING_TYPE.BUZZER, BUZZER.TWO_MIN)], [1, 0, 1, 0, 1, 0, 0, 0, 2, 0, 0, 0]);
});

test('the device time set packs the year as a word and the four fields as bytes', () => {
  assert.deepEqual(
    [...buildSetTime({ year: 2026, month: 12, day: 6, hour: 21, minute: 30 })],
    [0x0b, 0, 0, 0, 0xea, 0x07, 12, 6, 21, 30],
  );
});

test('the time reply unfolds its year byte through +48 and reads the fields', () => {
  // year 2026 travels as (2026 − 2048) mod 256 = 0xea — the firmware's own fold, +48 then +2000
  const t = parseTimeReply(Uint8Array.from([0x0c, 1, 0, 0, 0xea, 0, 12, 6, 21, 30]));
  assert.deepEqual(t, { result: 1, year: 2026, month: 12, day: 6, hour: 21, minute: 30 });
});

test('the email and wifi requests carry their strings in the fixed slots', () => {
  const e = buildSetEmail('a@b.co');
  assert.deepEqual([...e.subarray(0, 4)], [0x0e, 0, 6, 0]);
  assert.deepEqual([...e.subarray(4)], [...asc('a@b.co'), 0]);
  const w = buildSetWifi(0, 'MyWifi', 'secret');
  assert.equal(w.length, 264);
  assert.equal(w[0], 0x11);
  assert.equal(w[2], 0);
  assert.equal(u32(w, 4), 0);
  assert.equal(strAt(w, 8), 'MyWifi');
  assert.equal(w[8 + 6], 0);
  assert.equal(strAt(w, 136), 'secret');
});

test('the defence and the alarm-account requests carry their pairs and counts', () => {
  assert.deepEqual([...buildSetDefence(0, 1, [[1, 2], [3, 4]])], [0x14, 0, 0, 1, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0]);
  assert.deepEqual([...buildClearDefenceGroup(5)], [0x29, 0, 0, 0, 5, 0, 0, 0]);
  assert.deepEqual([...buildSetAlarmAccounts([101, 202])], [0x17, 0, 0, 2, 101, 0, 0, 0, 202, 0, 0, 0]);
  assert.deepEqual([...buildCheckUpdate()], [0x1d, 0, 0, 0, 1, 0, 0, 0]);
});

test('the settings reply pairs every type with its value and the status names them', () => {
  const p = new Uint8Array(20);
  p[0] = 2;
  p[1] = 1;
  p[2] = 2;
  putU32(p, 4, SETTING_TYPE.MOTION_DECT);
  putU32(p, 8, 1);
  putU32(p, 12, SETTING_TYPE.VOLUME);
  putU32(p, 16, 7);
  const r = parseSettingsReply(p);
  assert.equal(r.result, 1);
  assert.deepEqual(r.entries, [
    { type: 2, value: 1 },
    { type: 14, value: 7 },
  ]);
  const s = statusFrom(r.entries);
  assert.equal(s.motionDetect, 1);
  assert.equal(s.volume, 7);
  assert.equal(s.raw[2], 1);
  const typed = deviceStatusFromReply(p);
  assert.equal(typed.motionDetect, 1);
});

test('the device type entry splits into its main and sub halves', () => {
  const s = statusFrom([{ type: SETTING_TYPE.DEVICE_TYPE, value: 0x1234 | (0x5678 << 16) }]);
  assert.equal(s.deviceTypeMain, 0x1234);
  assert.equal(s.deviceTypeSub, 0x5678);
});

test('the plan-time word packs and unpacks its four fields', () => {
  const w = packPlanTime(8, 0, 22, 30);
  assert.equal(w, (8 << 24) | (22 << 16) | 30);
  assert.deepEqual(parsePlanTime(w), { fromHour: 8, fromMinute: 0, toHour: 22, toMinute: 30 });
});

test('the email reply reads the address and, when it comes, the SMTP block', () => {
  const short = new Uint8Array(12);
  short[0] = 0x0f;
  short[1] = 1;
  putU16(short, 2, 6);
  short.set(Uint8Array.from(asc('a@b.co')), 4);
  const r1 = parseEmailReply(short);
  assert.equal(r1.address, 'a@b.co');
  assert.equal(r1.smtp, undefined);

  const full = new Uint8Array(0x200);
  full[0] = 0x0f;
  full[1] = 1;
  putU16(full, 2, 6);
  full.set(Uint8Array.from(asc('a@b.co')), 4);
  putU32(full, 0x44, 25);
  full.set(Uint8Array.from(asc('smtp.example')), 0x48);
  full.set(Uint8Array.from(asc('user')), 0x88);
  full.set(Uint8Array.from(asc('pw')), 0xc8);
  full.set(Uint8Array.from(asc('subj')), 0x108);
  full.set(Uint8Array.from(asc('body')), 0x1a8);
  const r2 = parseEmailReply(full);
  assert.deepEqual(r2.smtp, { port: 25, server: 'smtp.example', user: 'user', password: 'pw', subject: 'subj', content: 'body' });
});

test('the wifi-list reply reads the count, the nibbles and the NUL-separated names', () => {
  const p = new Uint8Array(0x6c + 16);
  p[0] = 0x12;
  p[1] = 1;
  putU16(p, 2, 3);
  p[5] = 2;
  p[8] = (1 << 4) | 5;
  p[9] = (2 << 4) | 9;
  const names = asc('Net1') .concat(0, ...asc('Net2'), 0);
  p.set(Uint8Array.from(names), 0x6c);
  const r = parseWifiListReply(p);
  assert.equal(r.result, 1);
  assert.equal(r.currentId, 3);
  assert.equal(r.count, 2);
  assert.deepEqual(r.types, [1, 2]);
  assert.deepEqual(r.strengths, [5, 9]);
  assert.deepEqual(r.names, ['Net1', 'Net2']);
});

test('the defence reply reads the key and the area masks', () => {
  const r = parseDefenceReply(Uint8Array.from([0x15, 1, 2, 0xa5, 0xa0, 0x0f]));
  assert.equal(r.result, 1);
  assert.equal(r.count, 2);
  assert.equal(r.key, 0xa5);
  assert.deepEqual(r.areas, [0xa0, 0x0f]);
});

test('the alarm-accounts reply reads the max and the ids', () => {
  const p = new Uint8Array(12);
  p[0] = 0x18;
  p[1] = 1;
  p[2] = 10;
  p[3] = 2;
  putU32(p, 4, 101);
  putU32(p, 8, 202);
  const r = parseAlarmAccountsReply(p);
  assert.deepEqual(r, { result: 1, maxCount: 10, count: 2, ids: [101, 202] });
});

test('the version reply and its rendering match the app', () => {
  const p = new Uint8Array(0x14);
  p[0] = 0x28;
  p[1] = 1;
  putU32(p, 4, 0x04030201);
  putU32(p, 8, 9);
  putU32(p, 0xc, 10);
  putU32(p, 0x10, 11);
  const r = parseVersionReply(p);
  assert.equal(r.result, 1);
  assert.equal(versionString(r.cur), '4.3.2.1');
  assert.deepEqual([r.uboot, r.kernel, r.rootfs], [9, 10, 11]);
});

test('the update replies read their result words', () => {
  const c = new Uint8Array(10);
  c[0] = 0x1e;
  c[1] = 1;
  putU16(c, 4, 5);
  putU32(c, 6, 7);
  assert.deepEqual(parseUpdateCheckReply(c), { result: 1, cur: 5, upg: 7 });
  const d = new Uint8Array(10);
  d[0] = 0x20;
  d[1] = 1;
  putU16(d, 8, 42);
  assert.deepEqual(parseUpdateDoReply(d), { result: 1, value: 42 });
  assert.deepEqual(parseSimpleResult(Uint8Array.from([0x2a, 1]), 0x2a, 'a clear'), { result: 1 });
});

test('the message and the custom command take the sender from the envelope', () => {
  const m = new Uint8Array(4 + 5);
  m[0] = 5;
  putU16(m, 2, 5);
  m.set(Uint8Array.from(asc('hello')), 4);
  const r1 = parseMessagePush(m, 10000);
  assert.equal(r1.system, true);
  assert.equal(r1.text, 'hello');
  const r2 = parseMessagePush(m, 123);
  assert.equal(r2.system, false);
  assert.equal(r2.srcId, 123);
  const c = Uint8Array.from([0x1c, 0, 0, 0, 1, 2, 3]);
  assert.deepEqual([...parseCustomCmd(c, 55).data], [1, 2, 3]);
});

test('the alarm push reads its strings out of the fixed slots', () => {
  const p = new Uint8Array(0xb0);
  p[0] = 9;
  p[1] = 3;
  p[2] = 1;
  putU16(p, 4, 0x0201);
  p.set(Uint8Array.from(asc('Door')), 0x10);
  p.set(Uint8Array.from(asc('2026-12-06-21-30')), 0x18);
  p.set(Uint8Array.from(asc('/data/alarm')), 0x58);
  p.set(Uint8Array.from(asc('/data/video')), 0x98);
  putU32(p, 0xaa, 0x071e);
  const a = parseAlarmPush(p);
  assert.equal(a.type, 3);
  assert.equal(a.supportExtern, true);
  assert.equal(a.groupItem, 0x0201);
  assert.equal(a.time, '2026-12-06-21-30');
  assert.equal(a.imageDir, '/data/alarm');
  assert.equal(a.videoPath, '/data/video');
  assert.equal(a.sensorName, 'Door');
  assert.equal(a.deviceType, 0x071e);
});

test('the demux names every push the SDK knows and keeps the rest raw', () => {
  assert.equal(demuxPanelPush(Uint8Array.from([9, 1, 0])).kind, 'alarm');
  assert.equal(demuxPanelPush(Uint8Array.from([5, 0, 0, 0]), 7).kind, 'message');
  assert.equal(demuxPanelPush(Uint8Array.from([0x1c, 0, 0, 0, 1])).kind, 'customCmd');
  assert.equal(demuxPanelPush(Uint8Array.from([0xff, 3])).kind, 'notSupport');
  assert.equal(demuxPanelPush(Uint8Array.from([2, 1, 0, 0])).kind, 'settings');
  assert.equal(demuxPanelPush(Uint8Array.from([0x0c, 1, 0, 0, 0, 0, 1, 1, 1, 1])).kind, 'time');
  assert.equal(demuxPanelPush(Uint8Array.from([0x1e, 1, 0, 0, 0, 0, 0, 0, 0, 0])).kind, 'ota');
  assert.equal(demuxPanelPush(Uint8Array.from([0x1a, 9997])).kind, 'initPassword');
  assert.equal(demuxPanelPush(Uint8Array.from([200, 1, 2])).kind, 'other');
});

void runTests();