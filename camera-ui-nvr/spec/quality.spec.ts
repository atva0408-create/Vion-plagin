// How good the picture of the archive is (src/quality.ts, streamQuality of src/store.ts): the resolution, the codec,
// the bit rate and the key frames as the newest files have them, and the advice, which is given only where it is due:
// a quiet scene, a light stream beside a good one and a camera just set up anew get none.
// Run: npx tsx spec/quality.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import VionNvr from '../src/index.js';
import { qualityAdvice } from '../src/quality.js';

import type { MeasuredStream } from '../src/quality.js';
import type { Store } from '../src/store.js';

const noop = () => undefined;

// ------------------------------------------------------------------ the advice

const stream = (over: Partial<MeasuredStream> = {}): MeasuredStream => {
  const kbps = over.kbps ?? 3000;
  return { role: 'high', width: 1920, height: 1080, codec: 'h264', keyframeSec: 2, peakKbps: kbps, ...over, kbps };
};
const advice = (...streams: MeasuredStream[]) => qualityAdvice(streams, false);

assert.deepEqual(advice(stream()), []);
assert.deepEqual(advice(), []);
// the light stream beside a good one is light on purpose
assert.deepEqual(advice(stream({ role: 'low', width: 640, height: 360, kbps: 300 }), stream()), []);
assert.deepEqual(advice(stream({ role: 'low', width: 640, height: 360, kbps: 300 })), ['small']);
assert.deepEqual(advice(stream({ width: 1280, height: 720, kbps: 1000 })), []);
// a tall picture is as good as a wide one of as many points
assert.deepEqual(advice(stream({ width: 960, height: 1280 })), []);
// the better stream is there and is not recorded: that is what to change, not the resolution of the light one
assert.deepEqual(qualityAdvice([stream({ role: 'low', width: 640, height: 360, kbps: 300 })], true), ['high_off']);
// a quiet hour with one busy minute: the camera has the bits when it needs them
assert.deepEqual(advice(stream({ kbps: 200, peakKbps: 1500 })), []);
assert.deepEqual(advice(stream({ kbps: 200, peakKbps: 400 })), ['starved']);
// H.265 does with half
assert.deepEqual(advice(stream({ codec: 'h265', kbps: 400 })), []);
assert.deepEqual(advice(stream({ codec: 'h265', kbps: 200 })), ['starved']);
assert.deepEqual(advice(stream({ kbps: 12_000 })), ['excess']);
assert.deepEqual(advice(stream({ width: 3840, height: 2160, kbps: 12_000 })), ['h265']);
assert.deepEqual(advice(stream({ width: 3840, height: 2160, codec: 'h265', kbps: 12_000 })), []);
assert.deepEqual(advice(stream({ keyframeSec: 10 })), ['keyframes']);
// a codec nothing is known of is not judged
assert.deepEqual(advice(stream({ codec: 'av1', kbps: 10 })), []);

// ------------------------------------------------------------------ what the files say, through the recorder

const api = {
  storagePath: mkdtempSync(join(tmpdir(), 'nvr-quality-')),
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: { assistantAccess: async () => ({ allowed: false }), getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
};
const storage = { values: {}, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr({ log: noop, warn: noop, error: console.error, debug: noop, attention: noop, trace: noop } as never, api as never, storage as never);
const { store, cameras } = nvr as unknown as { store: Store; cameras: Map<string, unknown> };

const MINUTE = 60_000_000;
const start = Date.UTC(2026, 11, 20, 12) * 1000;
/** A file of a minute with a key frame every `every` seconds, at `kbps`. */
function file(camera: string, role: string, minute: number, over: { kbps?: number; every?: number; width?: number; height?: number; codec?: 'h264' | 'h265'; span?: number } = {}): void {
  const from = start + minute * MINUTE;
  const span = over.span ?? MINUTE;
  const keyframes: [number, number][] = [];
  for (let at = 0; at < span; at += (over.every ?? 2) * 1_000_000) keyframes.push([keyframes.length * 1000, from + at]);
  store.addSegment({
    camera_id: camera,
    role,
    start_us: from,
    end_us: from + span,
    path: `${camera}-${role}-${minute}.ts`,
    bytes: Math.round(((over.kbps ?? 3000) * 1000 * (span / 1_000_000)) / 8),
    codec: over.codec ?? 'h264',
    codec_string: 'avc1.640028',
    width: over.width ?? 1920,
    height: over.height ?? 1080,
    video_pid: 256,
    audio_pid: -1,
    keyframes: JSON.stringify(keyframes),
  });
}
const source = (id: string) => ({ _id: id });
function camera(id: string, roles: string[], device: Record<string, unknown> = {}): void {
  cameras.set(id, { device: { id, name: id, ...device }, recorders: new Map(roles.map((role) => [role, { isRecording: true }])), subscriptions: [] });
}
const shown = async (id: string) => {
  const { streams, advice: given } = (await nvr.getStorageStats()).cameras[id]!;
  return { streams, given };
};

// two streams as they are recorded, the better first; nothing to say about them
camera('good', ['low', 'high']);
for (let m = 0; m < 5; m++) {
  file('good', 'high', m, { kbps: 2000 + m * 500 });
  file('good', 'low', m, { width: 640, height: 360, kbps: 300, every: 4 });
}
assert.deepEqual(await shown('good'), {
  streams: [
    { role: 'high', width: 1920, height: 1080, codec: 'h264', kbps: 3000, keyframeSec: 2 },
    { role: 'low', width: 640, height: 360, codec: 'h264', kbps: 300, keyframeSec: 4 },
  ],
  given: undefined,
});

// set up anew three minutes ago: the hour before does not count
camera('changed', ['high']);
for (let m = 0; m < 30; m++) file('changed', 'high', m, { width: 640, height: 480, kbps: 100, every: 10 });
for (let m = 30; m < 33; m++) file('changed', 'high', m, { width: 2560, height: 1440, codec: 'h265', kbps: 2500 });
assert.deepEqual(await shown('changed'), {
  streams: [{ role: 'high', width: 2560, height: 1440, codec: 'h265', kbps: 2500, keyframeSec: 2 }],
  given: undefined,
});

// one key frame in a whole file: the interval is no less than the file; and a second of a camera that connected again,
// all key frame, does not make a poor stream a busy one
camera('poor', ['high']);
for (let m = 0; m < 5; m++) file('poor', 'high', m, { kbps: 150, every: 100 });
file('poor', 'high', 6, { kbps: 9000, span: 1_000_000 });
{
  const { streams, given } = await shown('poor');
  assert.equal(streams![0]!.keyframeSec! > 30, true, `${streams![0]!.keyframeSec}`);
  assert.deepEqual(given, ['starved', 'keyframes']);
}

// only the light stream recorded of a camera that has a better one; of a camera with one stream it is that one
camera('light', ['low'], { highResolutionSource: source('main'), lowResolutionSource: source('sub') });
camera('single', ['low'], { highResolutionSource: source('only'), lowResolutionSource: source('only') });
for (const id of ['light', 'single']) for (let m = 0; m < 3; m++) file(id, 'low', m, { width: 640, height: 360, kbps: 300 });
assert.deepEqual((await shown('light')).given, ['high_off']);
assert.deepEqual((await shown('single')).given, ['small']);

// not recorded any more, or not yet: nothing is said of the picture
camera('off', []);
file('off', 'high', 0);
camera('new', ['high']);
assert.deepEqual([await shown('off'), await shown('new')], [{ streams: undefined, given: undefined }, { streams: undefined, given: undefined }]);

console.log('quality.spec OK');
process.exit(0);
