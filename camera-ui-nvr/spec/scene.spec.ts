// What the model is shown of an event (scene.ts, index.ts describePictures): the moments of the whole picture, the
// people close up out of the recording, what the tracking tells of them; an event without a trace, without a
// recording, with a parked car; the night picture told.
// Needs ffmpeg with libx264 on PATH (or CAMERAUI_FFMPEG_PATH). Run: npx tsx spec/scene.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { capture } from '../src/frames.js';
import VionNvr from '../src/index.js';
import { planScene } from '../src/scene.js';

import type { EventPictures } from '../src/describer.js';

const FFMPEG = process.env.CAMERAUI_FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const T = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
const W = 1280;
const H = 720;

// ------------------------------------------------------------------ the plan

type Box = [number, number, number, number];
const person = (id: number, box: Box, more: object = {}) => ({ id, label: 'person', box, ...more });
const tick = (s: number, world: object[], attrs?: object[]) => ({ tMs: T + s * 1_000, world, ...(attrs ? { attrs } : {}) });
const none = { startTime: T, segments: [] };

{
  // one comes from the left and goes right, larger as they near; another joins in the middle; a parked car all along
  const ticks = Array.from({ length: 21 }, (_, s) =>
    tick(
      s,
      [
        { id: 9, label: 'vehicle', state: 'stationary', box: [0.4, 0.05, 0.2, 0.1] },
        person(1, [0.05 + s * 0.035, 0.4 - s * 0.01, 0.06 + s * 0.004, 0.2 + s * 0.015]),
        ...(s >= 8 && s <= 12 ? [person(2, [0.1, 0.3, 0.1, 0.4])] : []),
        // a flicker of the detector
        ...(s === 15 ? [person(3, [0.8, 0.8, 0.02, 0.02])] : []),
      ],
      s === 10 ? [{ type: 'face', label: 'Артём', parent: 1 }] : undefined,
    ),
  );
  const plan = planScene(none, ticks as never)!;
  assert.equal(plan.main, T + 10_000, 'the moment with both, in the middle of those they are about as large in');
  assert.deepEqual(plan.whole, [T + 1_000, T + 10_000, T + 19_000]);
  assert.deepEqual(plan.close.map((c) => c.who), ['человек 1', 'человек 2']);
  assert.ok(plan.whole.includes(plan.close[0].atMs), 'taken from a picture read anyway');
  assert.deepEqual(plan.facts, [
    'людей в кадре одновременно: 2',
    'человек 1: это Артём, сначала слева, в конце справа, приблизился к камере',
    'человек 2: слева, почти на месте, потом его не видно',
  ]);
}
{
  // a short event has one picture of the whole; alone, a parked car is what there is to tell; no boxes, no plan
  assert.deepEqual(planScene(none, [tick(0, [person(1, [0.4, 0.4, 0.1, 0.3])]), tick(1, [person(1, [0.4, 0.4, 0.1, 0.3])])] as never)!.whole.length, 1);
  const parked = planScene(none, [0, 1, 2].map((s) => tick(s, [{ id: 1, label: 'vehicle', state: 'stationary', box: [0.4, 0.4, 0.2, 0.2] }])) as never)!;
  assert.deepEqual(parked.close.map((c) => c.who), ['транспорт 1']);
  assert.equal(planScene(none, []), undefined);
  assert.equal(planScene(none, [{ tMs: 'x' }, { tMs: T, world: 'broken' }, tick(1, [person(1, [0, 0, 0, 0])])] as never), undefined);
}
{
  // a waiting room: three large ones sit by the camera, one of them hides the legs behind a bench at times; a small one
  // walks in, takes a bag and leaves by the side. The largest were shown, and the one who did it to nobody
  const sitting = (s: number) => [
    person(1, [0.05, 0.3, 0.25, 0.6]),
    person(2, [0.35, 0.3, 0.25, s % 4 < 2 ? 0.6 : 0.35]),
    person(3, [0.65 + (s % 2) * 0.01, 0.3, 0.25, 0.6]),
  ];
  const ticks = Array.from({ length: 21 }, (_, s) =>
    tick(s, [...sitting(s), ...(s >= 4 && s <= 14 ? [person(4, [Math.min(0.94, 0.4 + (s - 4) * 0.06), 0.1, 0.06, 0.22])] : [])]),
  );
  const plan = planScene(none, ticks as never)!;
  assert.equal(plan.close.length, 3);
  assert.ok(plan.close[0].box.width < 0.07, 'the one who walked comes first');
  assert.ok(plan.whole.every((at) => at >= T + 4_000 && at <= T + 14_000), `the whole pictures are of the time of the deed: ${plan.whole.map((at) => at - T)}`);
  assert.deepEqual(plan.facts, [
    'людей в кадре одновременно: 4',
    // four at once: the tracking renumbers people too often to say that somebody left
    'человек 1: сначала посередине, в конце справа',
    ...['слева', 'посередине', 'справа'].map((at, i) => `человек ${i + 2}: ${at}, почти на месте`),
  ]);
}
{
  // one walks to a parked car and gets in; the car across the yard is a part of the place
  const near = { id: 8, label: 'vehicle', state: 'stationary', box: [0.6, 0.4, 0.25, 0.3] };
  const across = { id: 9, label: 'vehicle', state: 'stationary', box: [0.02, 0.1, 0.2, 0.2] };
  const walks = (until: number) => Array.from({ length: 21 }, (_, s) => tick(s, [near, across, ...(s <= until ? [person(1, [0.1 + s * 0.055, 0.42, 0.06, 0.26])] : [])]));
  const got = planScene(none, walks(10) as never)!;
  assert.deepEqual(got.close.map((c) => [c.who, c.label]), [['человек', 'person'], ['транспорт 1', 'vehicle']]);
  assert.deepEqual(got.facts, ['человек: сначала слева, в конце справа, потом его не видно, последний раз у машины', 'транспорт 1: справа, почти на месте']);
  // stopped on the way: no car has anything to do with it
  const passing = planScene(none, walks(5) as never)!;
  assert.deepEqual(passing.close.map((c) => c.who), ['человек']);
  assert.equal(passing.facts.length, 1);
  // out by the side of the picture
  const left = planScene(none, Array.from({ length: 21 }, (_, s) => tick(s, s <= 10 ? [person(1, [Math.max(0, 0.5 - s * 0.05), 0.4, 0.06, 0.26])] : [across])) as never)!;
  assert.deepEqual(left.facts, ['человек: сначала посередине, в конце слева, потом его в кадре нет, последний раз у края слева']);
  // a small model read «в кадре 13 с» as thirteen people: no number but of people
  for (const facts of [got.facts, passing.facts, left.facts]) for (const fact of facts) assert.doesNotMatch(fact, /\d+ с\b/);
}
{
  // no trace: the moment and the boxes its segments kept, and nothing on who went where
  const plan = planScene({ startTime: T, segments: [{ firstSeen: T, lastSeen: T + 9_000, thumbnailAt: T + 4_000, detections: [{ label: 'person', box: { x: 0.7, y: 0.4, width: 0.1, height: 0.3 } }], attributes: [] }] }, [])!;
  assert.deepEqual([plan.whole, plan.close.map((c) => c.atMs), plan.facts], [[T + 4_000], [T + 4_000], ['человек: справа в кадре']]);
}

// ------------------------------------------------------------------ out of a recording

const dir = mkdtempSync(join(tmpdir(), 'nvr-scene-'));
/** Twenty seconds: one in red walks from the left to the right of a gray hall; `gray`: the same by night. */
function record(name: string, gray: boolean): string {
  const path = join(dir, name);
  const made = spawnSync(FFMPEG, [
    ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i'],
    `color=0x707070:s=${W}x${H}:r=5[t];color=red:s=64x216:r=5[r];[t][r]overlay=x='64+t*50':y=300:shortest=1${gray ? ',hue=s=0' : ''},format=yuv420p`,
    ...['-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-bf', '0', '-f', 'mpegts', path],
  ]);
  assert.equal(made.status, 0, made.stderr?.toString());
  return path;
}
function keyframesOf(file: string): number[][] {
  const probed = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=start_time:packet=pos,pts_time,flags', '-of', 'json', file], { encoding: 'utf8' });
  const { format, packets } = JSON.parse(probed.stdout) as { format: { start_time: string }; packets: { pos: string; pts_time: string; flags: string }[] };
  return packets.filter((p) => p.flags.startsWith('K')).map((p) => [Number(p.pos), T * 1000 + Math.round((Number(p.pts_time) - Number(format.start_time)) * 1e6)]);
}
/** Width, height and the share of red of a JPEG. */
async function seen(picture: Uint8Array): Promise<{ width: number; height: number; red: number }> {
  const probed = spawnSync(FFPROBE, ['-v', 'error', '-f', 'image2pipe', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-i', 'pipe:0'], { input: picture, encoding: 'utf8' });
  const [width, height] = probed.stdout.trim().split(',').map(Number);
  const raw = await capture(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1', '-vf', 'scale=100:100:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], picture);
  let red = 0;
  for (let i = 0; i < raw.length; i += 3) if (raw[i] > 150 && raw[i + 1] < 100) red++;
  return { width, height, red: red / 10_000 };
}

const noop = () => undefined;
const warned: string[] = [];
const logger = { log: noop, warn: (m: string) => void warned.push(m), error: console.error, debug: noop, attention: noop, trace: noop };
const api = {
  storagePath: mkdtempSync(join(tmpdir(), 'nvr-scene-store-')),
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: { assistantAccess: async () => ({ allowed: false }), getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
  proxy: { createProxy: () => ({}) },
};
const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr(logger as never, api as never, storage as never);
interface Internals {
  ffmpegPath: string;
  cameras: Map<string, unknown>;
  store: { addSegment(row: Record<string, unknown>): number; addTrace(eventId: string, ticks: { tMs: number }[]): void };
  thumbDir(cameraId: string, eventId: string): string;
  describePictures(event: unknown): Promise<EventPictures>;
}
const internals = nvr as unknown as Internals;
internals.ffmpegPath = FFMPEG;
for (const [camera, gray] of [['hall', false], ['night', true]] as const) {
  internals.cameras.set(camera, { device: { id: camera, name: camera }, recorders: new Map(), subscriptions: [] });
  const file = record(`${camera}.ts`, gray);
  internals.store.addSegment({
    ...{ camera_id: camera, role: 'high', start_us: T * 1000, end_us: (T + 20_000) * 1000, path: file, bytes: 1, codec: 'h264', codec_string: 'avc1.64000d', width: W, height: H },
    ...{ video_pid: 256, audio_pid: -1, keyframes: JSON.stringify(keyframesOf(file)) },
  });
}
/** An event of the walk with its trace and its stored card. */
function walk(id: string, cameraId: string, traced = true) {
  const event = { id, cameraId, startTime: T + 1_000, endTime: T + 18_000, segments: [{ firstSeen: T + 1_000, lastSeen: T + 18_000, detections: [{ label: 'person', score: 0.9 }], attributes: [] }] };
  if (traced) {
    internals.store.addTrace(
      id,
      Array.from({ length: 35 }, (_, i) => ({ tMs: T + 1_000 + i * 500, world: [person(1, [(64 + (1 + i / 2) * 50) / W, 300 / H, 64 / W, 216 / H])] })),
    );
  }
  const thumbs = internals.thumbDir(cameraId, id);
  mkdirSync(thumbs, { recursive: true });
  writeFileSync(join(thumbs, 'card-0.jpg'), Uint8Array.from([0xff, 0xd8, 7, 0xff, 0xd9]));
  return event;
}

{
  const { pictures, facts, night, card } = await internals.describePictures(walk('day', 'hall'));
  assert.equal(pictures.length, 4, 'three of the whole, one close up');
  assert.deepEqual(pictures.map((p) => p.shows?.replace(/, [\d:]+$/, '')), ['весь кадр', 'весь кадр', 'весь кадр', 'человек крупно']);
  const looks = await Promise.all(pictures.map((p) => seen(p.data)));
  assert.deepEqual(looks.slice(0, 3).map((l) => l.width).sort((a, b) => a - b), [768, 768, 1024], 'the one with the most to see is larger');
  assert.equal(Math.max(looks[3].width, looks[3].height), 448, 'a small person is brought closer');
  assert.ok(looks[3].red > 0.35, `they fill the close-up: ${looks[3].red}`);
  assert.ok(looks.slice(0, 3).every((l) => l.red > 0.005 && l.red < 0.05), `and are in every whole one: ${looks.map((l) => l.red)}`);
  assert.deepEqual(facts, ['человек: сначала слева, в конце справа']);
  assert.equal(night, undefined);
  assert.equal(card?.[2], 7, 'the notification keeps the card');
}
{
  const { pictures, night } = await internals.describePictures(walk('dark', 'night'));
  assert.equal(pictures.length, 4);
  assert.equal(night, true, 'the picture without colour is told: no colours are to be named');
}
{
  // nothing recorded (a camera not recorded): the card as before, with what the tracking tells
  const lost = await internals.describePictures(walk('lost', 'unrecorded'));
  assert.deepEqual([lost.pictures.length, lost.pictures[0].data[2], lost.pictures[0].shows], [1, 7, undefined]);
  assert.deepEqual(lost.facts, ['человек: сначала слева, в конце справа']);
  // no trace, no boxes: the card alone
  const bare = await internals.describePictures(walk('bare', 'hall', false));
  assert.deepEqual([bare.pictures.length, bare.facts], [1, undefined]);
  assert.deepEqual(warned, []);
}
{
  // the file of the recording gone meanwhile: said in the log, the card described
  internals.store.addSegment({
    ...{ camera_id: 'gone', role: 'high', start_us: T * 1000, end_us: (T + 20_000) * 1000, path: join(dir, 'no-such.ts'), bytes: 1, codec: 'h264', codec_string: 'avc1.64000d', width: W, height: H },
    ...{ video_pid: 256, audio_pid: -1, keyframes: JSON.stringify([[0, T * 1000]]) },
  });
  const gone = await internals.describePictures(walk('gone', 'gone'));
  assert.deepEqual([gone.pictures.length, gone.pictures[0].data[2]], [1, 7]);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /event gone/);
}

{
  // the event is in a file just begun, not in its index yet: the file before it ends 40 s earlier and shows another time
  const file = record('late.ts', false);
  const row = { camera_id: 'late', role: 'high', path: file, bytes: 1, codec: 'h264', codec_string: 'avc1.64000d', width: W, height: H, video_pid: 256, audio_pid: -1 };
  internals.cameras.set('late', { device: { id: 'late', name: 'late' }, recorders: new Map(), subscriptions: [] });
  internals.store.addSegment({ ...row, start_us: (T - 60_000) * 1000, end_us: (T - 40_000) * 1000, keyframes: JSON.stringify(keyframesOf(file).map(([at, us]) => [at, us - 60_000_000])) });
  internals.store.addSegment({ ...row, start_us: T * 1000, end_us: (T + 20_000) * 1000, keyframes: '[]' });
  const late = await internals.describePictures(walk('late', 'late'));
  assert.deepEqual([late.pictures.length, late.pictures[0].data[2]], [1, 7], 'the card, not a frame from before the event');
}

console.log('scene.spec: the moments, people close up, the tracking told, night, no trace, no recording — ok');
process.exit(0);
