// The MTP records, the stream control and the user data — the byte shapes the media rides in.
// Run: npx tsx spec/mtp.spec.ts
import assert from 'node:assert/strict';

import {
  CALL_LIVE,
  CHANNEL_PLAYBACK,
  DEF_HD,
  SC_CLOSE,
  SC_OPEN_WORD,
  SC_START,
  STREAM_CONTROL_LEN,
  SUBCMD_SWITCH_FILE,
  TYPE_AV,
  TYPE_STREAM_CONTROL,
  USER_DATA_LEN,
  USER_DATA_PAYLOAD_LEN,
  buildRecord,
  buildStreamControl,
  buildSwitchFile,
  buildUserData,
  buildUserDataRecord,
  liveParam,
  parseRecord,
  parseStreamControl,
  parseSwitchFile,
  parseUserData,
  splitRecords,
  userDataFlag,
} from '../src/mtp.js';
import { runTests, test } from './helpers.js';

test('a record round-trips plain and encrypted', () => {
  const body = Uint8Array.from([1, 2, 3, 4, 5]);
  const plain = buildRecord(TYPE_STREAM_CONTROL, body, 0);
  assert.deepEqual([...plain.subarray(0, 4)], [3, 0, 9, 0]);
  const p = parseRecord(plain);
  assert.equal(p.type, TYPE_STREAM_CONTROL);
  assert.deepEqual(p.body, body);
  const enc = buildRecord(TYPE_AV, body, 0x01);
  const q = parseRecord(enc);
  assert.equal(q.type, TYPE_AV);
  assert.equal(q.flag & 1, 1);
  assert.deepEqual(q.body, body);
  assert.throws(() => parseRecord(new Uint8Array(2)), /shorter than its header/);
});

test('splitRecords keeps the partial one for later', () => {
  const r1 = buildRecord(TYPE_AV, Uint8Array.from([1, 2, 3]), 0);
  const r2 = buildRecord(TYPE_AV, Uint8Array.from([4, 5, 6, 7]), 0);
  const first = splitRecords(Uint8Array.from([...r1, ...r2.subarray(0, r2.length - 2)]));
  assert.equal(first.records.length, 1);
  assert.equal(first.rest.length, r2.length - 2);
  const whole = splitRecords(Uint8Array.from([...first.rest, ...r2.subarray(r2.length - 2)]));
  assert.equal(whole.records.length, 1);
  assert.deepEqual([...whole.records[0].body], [4, 5, 6, 7]);
});

test('the stream control carries its 48 bytes', () => {
  const param = liveParam();
  const rec = buildStreamControl(0x39, SC_START, CALL_LIVE, param, 0xabcd);
  assert.equal(rec.length, STREAM_CONTROL_LEN);
  const sc = parseStreamControl(rec);
  assert.equal(sc.sessionId, 0x39);
  assert.equal(sc.subCmd, SC_START);
  assert.equal(sc.callType, CALL_LIVE);
  assert.equal(sc.word10, SC_OPEN_WORD);
  assert.deepEqual([...sc.param], [...param]);
  assert.equal(sc.passwordEnc, 0xabcd);
  assert.throws(() => parseStreamControl(rec.subarray(0, 40)), /48 bytes/);
  assert.throws(() => buildStreamControl(1, SC_START, 1, new Uint8Array(7), 0), /param must be 8 bytes/);
});

test('the live param is the definition and its zero', () => {
  assert.deepEqual([...liveParam()], [DEF_HD, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...liveParam(0)], [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('user data round-trips and refuses the wrong shape', () => {
  const payload = Uint8Array.from(Array.from({ length: 12 }, (_, i) => i));
  const ud = buildUserData(CHANNEL_PLAYBACK, SUBCMD_SWITCH_FILE, payload);
  assert.equal(ud.length, USER_DATA_LEN);
  const parsed = parseUserData(ud);
  assert.equal(parsed.channel, CHANNEL_PLAYBACK);
  assert.equal(parsed.subCmd, SUBCMD_SWITCH_FILE);
  assert.deepEqual(parsed.payload.subarray(0, 12), payload);
  assert.equal(parsed.builder, 2);
  assert.throws(() => buildUserData(1, 2, new Uint8Array(USER_DATA_PAYLOAD_LEN + 1)), /at most 20 bytes/);
  const bad = Uint8Array.from(ud);
  bad[0] = 0;
  assert.throws(() => parseUserData(bad), /not a user-data block/);
});

test('the switch file carries the descriptor and the offset', () => {
  const desc = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2]);
  const ud = buildSwitchFile(desc, 123);
  const parsed = parseSwitchFile(parseUserData(ud));
  assert.deepEqual([...parsed.descriptor], [...desc]);
  assert.equal(parsed.offsetS, 123);
  assert.throws(() => buildSwitchFile(new Uint8Array(7)), /8 bytes/);
  const rec = buildUserDataRecord(ud, 3);
  const parsedRec = parseRecord(rec);
  assert.equal(parsedRec.type, TYPE_AV);
  assert.equal(parsedRec.flag, userDataFlag(3));
  const inner = parseSwitchFile(parseUserData(parsedRec.body));
  assert.deepEqual([...inner.descriptor], [...desc]);
  assert.equal(inner.offsetS, 123);
});

test('the close control is the same 48 bytes with the close word', () => {
  const rec = buildStreamControl(0x39, SC_CLOSE, CALL_LIVE, new Uint8Array(8), 0);
  const sc = parseStreamControl(rec);
  assert.equal(sc.subCmd, SC_CLOSE);
  assert.equal(sc.sessionId, 0x39);
});

test('userDataFlag packs the nonce into the crypt bit', () => {
  assert.equal(userDataFlag(3), (3 << 4) | 1);
  assert.equal(userDataFlag(0x13), (3 << 4) | 1);
  assert.equal(userDataFlag(0), 1);
});

void runTests();