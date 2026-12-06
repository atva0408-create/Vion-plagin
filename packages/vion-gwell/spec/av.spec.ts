// The AV demux — the frame layout, the user-data blocks, the resync and the units.
// Run: npx tsx spec/av.spec.ts
import assert from 'node:assert/strict';

import {
  AUDIO_SLICE_STEP_US,
  AVParser,
  AV_HEADER_LEN,
  AV_MAGIC,
  MAX_SLICES,
  audioUnits,
  isKeyframe,
  nalTypes,
  parseStream,
  slicePtsOf,
  videoCodecOf,
  videoUnits,
} from '../src/av.js';
import { putU16, putU32 } from '../src/bytes.js';
import { buildUserData, CHANNEL_PLAYBACK, SUBCMD_SWITCH_FILE } from '../src/mtp.js';
import { runTests, test } from './helpers.js';

function putLe64(b: Uint8Array, off: number, v: number): void {
  let x = BigInt(Math.trunc(v));
  for (let i = 0; i < 8; i++) {
    b[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

function buildFrame(opts: {
  version?: number;
  ptype?: number;
  slices?: Uint8Array[];
  aux?: Uint8Array;
  pts?: number;
  pts2?: number;
  table2?: number[] | null;
}): Uint8Array {
  const slices = opts.slices ?? [];
  const aux = opts.aux ?? new Uint8Array(0);
  const version = opts.version ?? 0;
  const ptype = opts.ptype ?? 0;
  const n = slices.length;
  const lens = slices.map((s) => s.length);
  const tables = version & 1 ? 2 : 1;
  const total = AV_HEADER_LEN + 2 * n * tables + lens.reduce((a, c) => a + c, 0) + aux.length;
  const out = new Uint8Array(total);
  AV_MAGIC.forEach((m, i) => (out[i] = m));
  out[4] = version;
  out[5] = ptype;
  putU16(out, 6, n);
  putU32(out, 8, aux.length);
  putLe64(out, 12, opts.pts ?? 0);
  putLe64(out, 20, opts.pts2 ?? 0);
  let cur = AV_HEADER_LEN;
  for (const l of lens) {
    putU16(out, cur, l);
    cur += 2;
  }
  if (version & 1) {
    const table2 = opts.table2 ?? lens.map((_, i) => i * 3);
    for (const t of table2) {
      putU16(out, cur, t);
      cur += 2;
    }
  }
  for (const s of slices) {
    out.set(s, cur);
    cur += s.length;
  }
  out.set(aux, cur);
  return out;
}

test('a video frame parses into its slices and its aux', () => {
  const s1 = Uint8Array.from([1, 2, 3]);
  const s2 = Uint8Array.from([4, 5]);
  const aux = Uint8Array.from([9, 8, 7, 6, 5]);
  const frame = buildFrame({ slices: [s1, s2], aux, pts: 1000, pts2: 500 });
  const [raw] = new AVParser().feed(frame);
  assert.ok(raw);
  const item = 'slices' in raw ? raw : null;
  assert.ok(item);
  assert.equal(item.version, 0);
  assert.equal(item.ptype, 0);
  assert.deepEqual([...item.slices[0]], [...s1]);
  assert.deepEqual([...item.slices[1]], [...s2]);
  assert.deepEqual([...item.video], [...aux]);
  assert.equal(item.pts, 1000);
  assert.equal(item.pts2, 500);
  assert.equal(videoCodecOf(item.version), 'h264');
  assert.equal(videoCodecOf(0x10), 'hevc');
});

test('the header-only frame is a user-data block', () => {
  const payload = Uint8Array.from([1, 2, 3, 4]);
  const ud = buildUserData(CHANNEL_PLAYBACK, SUBCMD_SWITCH_FILE, payload, 1);
  const items = parseStream([ud]);
  assert.equal(items.length, 1);
  const item = items[0];
  assert.ok('data' in item);
  assert.equal(item.data.channel, CHANNEL_PLAYBACK);
  assert.equal(item.data.subCmd, SUBCMD_SWITCH_FILE);
  assert.deepEqual([...item.data.payload.subarray(0, 4)], [...payload]);
});

test('garbage before a magic resyncs', () => {
  const frame = buildFrame({ slices: [Uint8Array.from([1])], aux: Uint8Array.from([2, 3]) });
  const parser = new AVParser();
  assert.equal(parser.feed(Uint8Array.from([0xde, 0xad, 0xbe])).length, 0);
  const second = parser.feed(frame);
  assert.equal(parser.resyncs, 1);
  assert.equal(second.length, 1);
});

test('a frame split across feeds arrives whole', () => {
  const frame = buildFrame({ slices: [Uint8Array.from([1, 2, 3])], aux: Uint8Array.from([4, 5, 6, 7]) });
  const parser = new AVParser();
  assert.equal(parser.feed(frame.subarray(0, frame.length - 2)).length, 0);
  const rest = parser.feed(frame.subarray(frame.length - 2));
  assert.equal(rest.length, 1);
  const raw = rest[0];
  assert.ok(raw);
  const item = 'slices' in raw ? raw : null;
  assert.ok(item);
  assert.deepEqual([...item.video], [4, 5, 6, 7]);
});

test('more slices than the table holds are skipped', () => {
  const frame = buildFrame({ slices: Array.from({ length: MAX_SLICES + 1 }, (_, i) => Uint8Array.from([i & 0xff])) });
  const items = parseStream([frame]);
  assert.equal(items.length, 0);
});

test('the nal types and the keyframe marks', () => {
  const h264Key = Uint8Array.from([0, 0, 0, 1, 0x65, 1, 2]);
  const h264Non = Uint8Array.from([0, 0, 0, 1, 0x41, 1, 2]);
  assert.deepEqual(nalTypes(h264Key), [5]);
  assert.deepEqual(nalTypes(h264Non), [1]);
  assert.ok(isKeyframe(h264Key));
  assert.equal(isKeyframe(h264Non), false);
  const hevcKey = Uint8Array.from([0, 0, 0, 1, 0x21, 0x01, 1, 2]);
  const hevcNon = Uint8Array.from([0, 0, 0, 1, 0x01, 0x01, 1, 2]);
  assert.deepEqual(nalTypes(hevcKey, 'hevc'), [16]);
  assert.deepEqual(nalTypes(hevcNon, 'hevc'), [0]);
  assert.ok(isKeyframe(hevcKey, 'hevc'));
  assert.equal(isKeyframe(hevcNon, 'hevc'), false);
});

test('video and audio units pick their frames', () => {
  const video = buildFrame({ slices: [], aux: Uint8Array.from([0, 0, 0, 1, 0x65, 1]), pts: 100 });
  const audio = buildFrame({ slices: [Uint8Array.from([0xa]), Uint8Array.from([0xb])], pts: 200 });
  const items = parseStream([video, audio]);
  const units = videoUnits(items);
  assert.equal(units.length, 1);
  assert.equal(units[0].pts, 100);
  assert.ok(units[0].keyframe);
  assert.equal(units[0].codec, 'h264');
  const au = audioUnits(items);
  assert.equal(au.length, 1);
  assert.equal(au[0].pts, 200);
  assert.equal(au[0].frames.length, 2);
  assert.deepEqual([...au[0].frames[0]], [0xa]);
});

test('the slice points step by 20 ms and the second table wins none of it', () => {
  const frame = buildFrame({ slices: [Uint8Array.from([1]), Uint8Array.from([2])], pts2: 1000 });
  const [raw] = parseStream([frame]);
  assert.ok(raw);
  const item = 'slices' in raw ? raw : null;
  assert.ok(item);
  assert.equal(slicePtsOf(item, 2), 1000 + 2 * AUDIO_SLICE_STEP_US);
  const withTable = buildFrame({ version: 1, slices: [Uint8Array.from([1])], table2: [77] });
  const [raw2] = parseStream([withTable]);
  assert.ok(raw2);
  const item2 = 'slices' in raw2 ? raw2 : null;
  assert.ok(item2);
  assert.deepEqual(item2.sliceTable2, [77]);
  assert.equal(slicePtsOf(item2, 0), null);
});

void runTests();