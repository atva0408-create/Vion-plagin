// Who was at a marked place, through the recorder (placeVisits, placeVisitPicture) and the assistant (place_history:
// visits, the timeline of a history, a thing gone by now): a table with a dark box on it until the 12th second of a
// recording, a person at it as it goes, a car that stands by it in two events, a passer-by who never comes near.
// Needs ffmpeg with libx264 on PATH (or CAMERAUI_FFMPEG_PATH). Run: npx tsx spec/place-visits.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import VionNvr from '../src/index.js';

import type { AssistantToolContext } from '@camera.ui/sdk';

const FFMPEG = process.env.CAMERAUI_FFMPEG_PATH ?? 'ffmpeg';
const dir = mkdtempSync(join(tmpdir(), 'nvr-visits-'));
const BOX = { x: 150 / 320, y: 150 / 240, width: 30 / 320, height: 20 / 240 };
// an hour ago, on a whole second
const T = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;

function file(name: string, until: number): string {
  const path = join(dir, name);
  const picture = `nullsrc=s=320x240:r=10,format=yuv420p,geq=lum='128+60*sin(X/7)*cos(Y/5)':cb='128+40*sin(X/9)':cr=128`;
  const box = `drawbox=x=150:y=150:w=30:h=20:color=black:t=fill:enable='lt(t,${until})'`;
  const encode = ['-t', '10', '-c:v', 'libx264', '-g', '10', '-pix_fmt', 'yuv420p', '-f', 'mpegts'];
  const made = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${picture},${box}`, ...encode, path]);
  assert.equal(made.status, 0, made.stderr?.toString());
  return path;
}

const noop = () => undefined;
const logger = { log: noop, warn: noop, error: console.error, debug: noop, attention: noop, trace: noop };
const api = {
  storagePath: mkdtempSync(join(tmpdir(), 'nvr-visits-store-')),
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: {
    assistantAccess: async () => ({ allowed: false }),
    getFFmpegPath: () => new Promise<string>(noop),
    getPluginsByInterface: async () => [],
  },
  proxy: { createProxy: () => ({}) },
};
const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr(logger as never, api as never, storage as never);
(nvr as unknown as { ffmpegPath: string }).ffmpegPath = FFMPEG;
const cameras = (nvr as unknown as { cameras: Map<string, unknown> }).cameras;
for (const [id, name] of [['desk', 'Стол'], ['yard', 'Двор']]) {
  cameras.set(id, { device: { id, name }, recorders: new Map(), subscriptions: [] } as never);
}

type Tick = { tMs: number; world?: unknown[]; attrs?: unknown[] };
type Store = { addSegment(row: Record<string, unknown>): number; updateSegment(id: number, endUs: number, bytes: number, keyframes: string): void; addTrace(eventId: string, ticks: Tick[]): void };
const store = (nvr as unknown as { store: Store }).store;
/** A row of the archive; `indexed`: how many seconds of the file its index says so far. */
function recorded(camera: string, path: string, startMs: number, indexed = 10): number {
  const start = startMs * 1000;
  return store.addSegment({
    camera_id: camera,
    role: 'high',
    start_us: start,
    end_us: start + indexed * 1e6,
    path,
    bytes: 1,
    codec: 'h264',
    codec_string: 'avc1.64000d',
    width: 320,
    height: 240,
    video_pid: 256,
    audio_pid: -1,
    keyframes: JSON.stringify(Array.from({ length: indexed }, (_, k) => [k * 1000, start + k * 1e6])),
  });
}
const files = [file('a.ts', 10), file('b.ts', 2)];
for (const [i, path] of files.entries()) recorded('desk', path, T + i * 10_000);

const event = async (id: string, cameraId: string, from: number, to: number, detections: unknown[] = [{ label: 'person', score: 0.9 }]) =>
  nvr.ingestDetectionEvent(
    cameraId,
    'end' as never,
    {
      id,
      cameraId,
      state: 'ended',
      startTime: T + from * 1000,
      endTime: T + to * 1000,
      lastUpdate: T + to * 1000,
      types: ['object'],
      triggers: [],
      segmentIndex: 0,
      segments: [{ firstSeen: T + from * 1000, lastSeen: T + to * 1000, detections }],
    } as never,
  );
const BY_IT = [0.4, 0.3, 0.15, 0.6];
const FAR = [0.02, 0.3, 0.1, 0.5];
const track = (from: number, to: number, world: (s: number) => unknown[], attrs?: unknown[]): Tick[] =>
  Array.from({ length: (to - from) * 2 + 1 }, (_, i) => ({ tMs: T + from * 1000 + i * 500, world: world(from + i / 2), ...(attrs && i === 0 ? { attrs } : {}) }));

// 2-4 s someone passes far off; 9-15 s Анна comes, is at the table 11-13 s, and goes
await event('passer', 'desk', 2, 4);
store.addTrace('passer', track(2, 4, () => [{ id: 1, label: 'person', state: 'moving', box: FAR }]));
await event('taker', 'desk', 9, 15);
store.addTrace(
  'taker',
  track(9, 15, (s) => [{ id: 2, label: 'person', state: 'moving', box: s >= 11 && s <= 13 ? BY_IT : FAR }], [{ type: 'face', label: 'Анна', parent: 2 }]),
);

const seconds = (ms: number) => (ms - T) / 1000;

// ---- the recorder: the one at the place with their name and time, not the passer-by; told apart from the archive's end
{
  const answer = await nvr.placeVisits('desk', { area: BOX, fromMs: T, toMs: T + 20_000 });
  assert.deepEqual(
    answer.visits.map((v) => [v.eventId, v.label, v.name, seconds(v.fromMs), seconds(v.toMs)]),
    [['taker', 'person', 'Анна', 11, 13]],
  );
  assert.deepEqual([answer.events, answer.untracked, answer.beforeMs], [2, 0, undefined]);
  assert.equal((await nvr.placeVisits('desk', { area: BOX, fromMs: T, toMs: T + 10_500 })).visits.length, 0, 'before they came');
  assert.equal((await nvr.placeVisits('yard', { area: BOX, fromMs: T, toMs: T + 20_000 })).visits.length, 0, 'another camera');
  await assert.rejects(nvr.placeVisits('desk', { area: { x: 0 } as never, fromMs: T, toMs: T + 20_000 }), /area must be/);
  // an odd range is an empty answer, a frame of another shape is taken into the picture
  assert.equal((await nvr.placeVisits('desk', { area: BOX, fromMs: T + 20_000, toMs: T })).visits.length, 0);
}

// ---- the picture of a visit: a small JPEG; nothing where nothing is recorded; black under a privacy zone
{
  const [visit] = (await nvr.placeVisits('desk', { area: BOX, fromMs: T, toMs: T + 20_000 })).visits;
  const picture = await nvr.placeVisitPicture('desk', visit.bestMs, visit.box);
  assert.ok(picture && picture[0] === 0xff && picture[1] === 0xd8, 'a JPEG');
  const mean = (jpeg: Uint8Array) =>
    spawnSync(FFMPEG, ['-v', 'error', '-i', 'pipe:0', '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', 'pipe:1'], { input: Buffer.from(jpeg) }).stdout[0]!;
  assert.ok(mean(picture) > 80);
  const device = (cameras.get('desk') as { device: { zones?: unknown } }).device;
  device.zones = { privacy: [{ name: 'всё', points: [[0, 0], [100, 0], [100, 100], [0, 100]], dropDetections: true }] };
  assert.ok(mean((await nvr.placeVisitPicture('desk', visit.bestMs, visit.box))!) < 30, 'hidden by the privacy zone');
  device.zones = undefined;
  assert.equal(await nvr.placeVisitPicture('desk', T - 86_400_000, visit.box).catch(() => undefined), undefined);
  assert.equal(await nvr.placeVisitPicture('desk', visit.bestMs, { x: 'a' } as never), undefined);
}

// ---- a car that stands there in two events of a day, an event without a trace, pages without a gap or a repeat
{
  const H = 3600;
  const car = [{ id: 1, label: 'vehicle', state: 'stationary', box: BY_IT }];
  for (const [i, s] of [-5 * H, -3 * H].entries()) {
    await event(`car${i}`, 'yard', s, s + 10);
    store.addTrace(`car${i}`, track(s, s + 10, () => car));
  }
  await event('old', 'yard', -8 * H, -8 * H + 6, [{ label: 'animal', score: 0.8, box: { x: 0.4, y: 0.5, width: 0.2, height: 0.2 } }]);
  const day = { area: BOX, fromMs: T - 20 * H * 1000, toMs: T };
  const all = await nvr.placeVisits('yard', day);
  assert.deepEqual(
    all.visits.map((v) => [v.label, seconds(v.fromMs) / H, v.still, v.rough]),
    [['vehicle', -5, true, undefined], ['animal', -8, undefined, true]],
  );
  assert.equal(all.untracked, 1);

  for (let i = 0; i < 12; i++) {
    await event(`p${i}`, 'yard', -10 * H - i * 600, -10 * H - i * 600 + 4);
    store.addTrace(`p${i}`, track(-10 * H - i * 600, -10 * H - i * 600 + 4, () => [{ id: 1, label: 'person', state: 'moving', box: BY_IT }]));
  }
  const paged: string[] = [];
  let beforeMs: number | undefined;
  let pages = 0;
  do {
    const page = await nvr.placeVisits('yard', { ...day, limit: 5, ...(beforeMs === undefined ? {} : { beforeMs }) });
    paged.push(...page.visits.map((v) => v.eventId));
    beforeMs = page.beforeMs;
    assert.ok(++pages < 10, 'the pages end');
  } while (beforeMs !== undefined);
  assert.equal(new Set(paged).size, paged.length, `no repeats: ${paged.join(' ')}`);
  assert.equal(paged.filter((id) => id.startsWith('p')).length, 12);
  assert.ok(pages > 1);
}

const ctx: AssistantToolContext = { userId: 'u1', role: 'user', language: 'ru', timezone: 'Europe/Moscow' };
const iso = (ms: number) => new Date(ms).toISOString();
const clock = (ms: number) => new Date(ms + 3 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const call = async (input: Record<string, unknown>) => {
  const result = await nvr.callAssistantTool('place_history', { camera: 'Стол', area: BOX, ...input }, ctx);
  assert.equal(result.error, undefined, String(result.error));
  return result as typeof result & { content: Record<string, any> };
};

// ---- the assistant: who was here, with a picture and a button; nobody is said with what is not counted
{
  const result = await call({ time: iso(T + 15_000), mode: 'visits', from: iso(T), to: iso(T + 20_000) });
  assert.deepEqual(result.content.visits, [{ who: 'person', name: 'Анна', from: clock(T + 11_000), to: clock(T + 13_000), eventId: 'taker' }]);
  assert.match(result.content.note, /not things/);
  assert.equal(result.images?.length, 1);
  assert.match(result.images![0].caption ?? '', /Анна/);
  assert.deepEqual(result.references?.map((r) => [r.kind, r.id]), [['camera', 'desk']]);
  // the time asked about need not hold the moment of the frame
  assert.equal((await call({ time: iso(T + 15_000), mode: 'visits', from: iso(T), to: iso(T + 5000) })).content.count, 0);
  const wrong = await nvr.callAssistantTool('place_history', { camera: 'Стол', area: BOX, time: iso(T), mode: 'visits', from: iso(T + 9000), to: iso(T) }, ctx);
  assert.match(wrong.error ?? '', /from is after to/);
}

// ---- a person marked: their whole way through the picture, not only the time at the place; who was on another camera
// right after; an admin is told how to follow them by the look; nobody tracked there: said, with who was at the place
{
  await event('yard-after', 'yard', 50, 55);
  await event('yard-late', 'yard', 600, 605);
  const marked = { time: iso(T + 12_000), mode: 'person', area: { x: 0.38, y: 0.25, width: 0.2, height: 0.7 } };
  const { content, images, references } = await call(marked);
  assert.deepEqual([content.who, content.name, content.event], ['person', 'Анна', 'taker']);
  assert.deepEqual([content.inPicture.from, content.inPicture.to], [clock(T + 9000), clock(T + 15_000)]);
  assert.match(content.inPicture.cameAt, /left/);
  assert.deepEqual(content.otherCamerasBefore, []);
  assert.deepEqual(content.otherCamerasAfter.map((e: { id: string; camera: string }) => [e.id, e.camera]), [['yard-after', 'Двор']], 'three minutes after, not ten');
  assert.equal(content.next, undefined, 'following over the cameras is for an admin');
  assert.ok(images && images.length >= 1 && images.length <= 3);
  assert.ok(references?.some((r) => r.id === 'yard-after'));
  const admin = await nvr.callAssistantTool('place_history', { camera: 'Стол', ...marked }, { ...ctx, role: 'admin' });
  assert.deepEqual((admin.content as { next: unknown }).next, {
    tool: 'person_route',
    why: 'the same person on the other cameras by clothes and build',
    arguments: { event: 'taker', person: 2 },
  });
  // a corner nobody was in
  const empty = await call({ ...marked, area: { x: 0.9, y: 0, width: 0.1, height: 0.1 } });
  assert.match(empty.content.notTracked, /tracked nobody/);
  assert.equal(empty.content.count, 0);
}

// ---- what happened here: the change with who was at it, and both in one line of time
{
  const { content } = await call({ time: iso(T + 5000), mode: 'history', from: iso(T), to: iso(T + 20_000) });
  const [change] = content.changes.filter((c: { what: string }) => c.what === 'the place changed');
  assert.deepEqual(change.atThePlace.map((v: { name: string }) => v.name), ['Анна']);
  assert.deepEqual(content.timeline.map((line: string) => line.replace(/^.*?: /, '').replace(/ \(change \d+\)/, '')), ['Анна was at the place', 'the place changed']);
}

// ---- a thing gone by now, the empty place marked: when it went and how to follow it; the place never different
{
  const { content, references } = await call({ time: iso(T + 18_000), mode: 'missing', from: iso(T) });
  assert.equal(content.mode, 'missing');
  assert.equal(content.went.lastThere, clock(T + 11_000));
  assert.equal(content.went.gone, clock(T + 12_000));
  assert.equal(content.notFound, undefined);
  assert.deepEqual(
    [content.next.tool, content.next.arguments.camera, content.next.arguments.time, content.next.arguments.mode, content.next.arguments.carried],
    ['marked_thing', 'desk', iso(T + 11_000), 'gone', true],
  );
  assert.ok(Date.parse(content.next.arguments.to) <= Date.now());
  assert.equal(references![0].timestamp, T + 11_000, 'the first button shows the thing still there');
  const never = await call({ time: iso(T + 9000), mode: 'missing', from: iso(T) });
  assert.match(never.content.notFound, /Look further back/);
  assert.equal(never.content.next, undefined);
  // marked in the live picture: a moment that is not in the archive yet is taken as its end
  const live = await nvr.callAssistantTool('place_history', { camera: 'Стол', area: BOX, time: iso(Date.now()), mode: 'missing' }, ctx);
  // A live arrival reads only the interval index, not a week's worth of keyframe lists or unrelated trajectories.
  const recorder = nvr as any;
  const oldRuns = recorder.recordedRuns;
  const oldVisits = recorder.placeVisits;
  recorder.recordedRuns = () => { throw new Error('read a whole week of segment data'); };
  recorder.placeVisits = () => { throw new Error('read unrelated tracks'); };
  try {
    const sampled = await call({ time: iso(Date.now()), mode: 'appeared', live: true });
    assert.equal(sampled.content.sampledArrival.reference, clock(T + 19_000));
    assert.equal(sampled.content.sampledArrival.before, undefined);
  } finally {
    recorder.recordedRuns = oldRuns;
    recorder.placeVisits = oldVisits;
  }
  const told = live.content as { went?: { gone: string }; markedUnrecorded?: string } | undefined;
  assert.equal(told?.went?.gone, clock(T + 12_000), String(live.error));
  assert.match(told?.markedUnrecorded ?? '', /nothing is recorded/, 'the hour since is not passed off as looked at');
  assert.equal(content.markedUnrecorded, undefined);
}

// ---- marked in the live picture and asked at once: the file being written is indexed every 4 s, the moment marked is
// past what its index says; and a file just begun has nothing indexed at all
{
  const begun = Date.now() - 9000;
  recorded('gate', files[0], begun - 10_000);
  const live = recorded('gate', files[1], begun, 6);
  const gate = { device: { id: 'gate', name: 'Ворота' }, recorders: new Map([['high', { liveSegmentId: live }]]), subscriptions: [] };
  cameras.set('gate', gate);
  const ask = async () => {
    const asked = await nvr.callAssistantTool('place_history', { camera: 'Ворота', area: BOX, time: iso(Date.now()), mode: 'missing' }, ctx);
    assert.equal(asked.error, undefined, String(asked.error));
    const went = (asked.content as { went?: { lastThere: string; gone: string } }).went;
    assert.deepEqual([went?.lastThere, went?.gone], [clock(begun + 1000), clock(begun + 2000)]);
  };
  await ask();
  assert.ok((await nvr.placeVisitPicture('gate', Date.now(), BOX))?.length, 'a picture of the newest seconds');
  store.updateSegment(live, (begun + 9000) * 1000, 1, JSON.stringify(Array.from({ length: 9 }, (_, k) => [k * 1000, (begun + k * 1000) * 1000])));
  gate.recorders.set('high', { liveSegmentId: recorded('gate', join(dir, 'c.ts'), Date.now(), 0) });
  await ask();
  assert.ok((await nvr.placeVisitPicture('gate', Date.now(), BOX))?.length, 'and while the new file has nothing yet');
}

console.log('place-visits.spec: who was at the place, its pages and pictures, the visits, the timeline and the missing thing of place_history OK');
process.exit(0);
