// Vehicles, animals and things that look alike (searchSimilarQuery with a label, similar_events), through the real NVR
// plugin class with a fake host API and a fake CLIP plugin: by the pictures the search by description files of each
// object. What a picture is of the attribute names, not the first object of its segment: a car seen while somebody walks
// by is a car. A place marked on the picture is asked for by the object the camera tracked there, a handed picture is
// made square before a model sees it. Bands go by the model, a filter and a limit as for people.
// Run: npx tsx spec/looks.spec.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { objectOf } from '../src/semantic.js';
import VionNvr from '../src/index.js';

const MODEL = 'clip-vit-base-patch32';
const dim = 8;
/** A unit vector between two looks: its cosine with the first is `share`. */
function look(a: number, b: number, share: number): number[] {
  const v = Array.from({ length: dim }, () => 0);
  v[a] = share;
  v[b] = Math.sqrt(Math.max(0, 1 - share * share));
  return v;
}
const RED_CAR = look(0, 1, 1);
const DOG = look(4, 5, 1);

const noop = () => undefined;
const warned: string[] = [];
const logger = { log: noop, warn: (...a: unknown[]) => void warned.push(a.join(' ')), error: console.error, debug: noop, attention: noop, trace: noop };
let encoders = 1;
let answer: { embedding: number[]; embeddingModel: string } = { embedding: RED_CAR, embeddingModel: MODEL };
const embedded: Uint8Array[] = [];
const api = {
  storagePath: mkdtempSync(join(tmpdir(), 'nvr-looks-')),
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: {
    getFFmpegPath: async () => 'ffmpeg',
    getPluginsByInterface: async (iface: string) => (iface === 'ClipDetection' ? Array.from({ length: encoders }, (_, i) => ({ id: `clip${i}` })) : []),
  },
  proxy: {
    createProxy: () => ({
      embedImages: async (images: Uint8Array[]) => {
        embedded.push(images[0]!);
        return [{ embeddings: [{ embedding: answer.embedding }], embeddingModel: answer.embeddingModel }];
      },
    }),
  },
};
const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr(logger as never, api as never, storage as never);
(nvr as unknown as { ffmpegPath: string }).ffmpegPath = 'ffmpeg';
const cameras = (nvr as unknown as { cameras: Map<string, unknown> }).cameras;
for (const [id, name] of [['yard', 'Двор'], ['gate', 'Ворота']]) cameras.set(id!, { device: { id, name }, recorders: new Map(), subscriptions: [] } as never);

const MIN = 60_000;
const T0 = Date.now() - 5 * 3_600_000;
const at = (minutes: number) => T0 + minutes * MIN;
type Seen = { label: string; track: number; vec: number[]; model?: string };
/** A segment lists one object a class, a person first, as the server sends it. */
function segment(t: number, seen: Seen[], detections: { label: string; trackId: number }[] = seen.map(({ label, track }) => ({ label, trackId: track }))) {
  return {
    firstSeen: t,
    lastSeen: t + 4000,
    zones: [],
    detections: detections.map((d) => ({ ...d, score: 0.9 })),
    attributes: seen.map(({ label, track, vec, model = MODEL }) => ({ type: 'clip', label, parentTrackId: track, clipEmbedding: vec, clipEmbeddingModel: model })),
  };
}
async function moment(id: string, cameraId: string, minutes: number, ...segments: ReturnType<typeof segment>[]) {
  const t = at(minutes);
  const event = { id, cameraId, state: 'ended', startTime: t, endTime: t + 5000, lastUpdate: t + 5000, types: ['object'], triggers: [], segmentIndex: 0, segments };
  await nvr.ingestDetectionEvent(cameraId, 'segment-end' as never, event as never);
}
const car = (vec: number[], track = 1, model?: string): Seen => ({ label: 'vehicle', track, vec, model });

await moment('red-1', 'gate', 0, segment(at(0), [car(RED_CAR)]));
await moment('red-2', 'yard', 10, segment(at(10), [car(look(0, 1, 0.96), 7)]));
// somebody walks by the same car: the person is the first of the segment, the car has two pictures of other cars beside
await moment('red-walk', 'yard', 60, segment(at(60), [car(look(0, 1, 0.975), 9)], [{ label: 'person', trackId: 3 }]));
await moment('kind-only', 'yard', 70, segment(at(70), [car(look(0, 1, 0.93))])); // over the bottom of the band, under its middle
await moment('blue', 'yard', 80, segment(at(80), [car(look(0, 1, 0.9))])); // under the band of vehicles, in that of things
// the same look, but a person and an animal by name
await moment('not-a-car', 'yard', 90, segment(at(90), [{ label: 'person', track: 1, vec: RED_CAR }, { label: 'animal', track: 2, vec: RED_CAR }]));
await moment('dog-1', 'yard', 100, segment(at(100), [{ label: 'animal', track: 1, vec: DOG }]));
await moment('dog-2', 'gate', 101, segment(at(101), [{ label: 'animal', track: 1, vec: look(4, 5, 0.8) }]));
await moment('dogs', 'gate', 105, segment(at(105), [{ label: 'animal', track: 1, vec: look(4, 5, 0.95) }, { label: 'animal', track: 2, vec: look(4, 5, 0.9) }]));
await moment('bag-1', 'yard', 110, segment(at(110), [{ label: 'сумка', track: 1, vec: look(6, 7, 1) }]));
await moment('bag-2', 'gate', 111, segment(at(111), [{ label: 'сумка', track: 1, vec: look(6, 7, 0.9) }]));
// two cars in one moment, and a second segment
await moment('two', 'gate', 120, segment(at(120), [car(look(2, 3, 1), 1), car(look(0, 1, 0.99), 2)], [{ label: 'vehicle', trackId: 1 }]), segment(at(125), [car(look(2, 3, 0.98), 5)]));

const from = (eventId: string, segmentIndex = 0, trackId?: number) => ({ eventId, segment: segmentIndex, ...(trackId === undefined ? {} : { trackId }) });
const ids = (result: { matches: { eventId: string; segment: number }[] }) => result.matches.map((m) => (m.segment ? `${m.eventId}:${m.segment}` : m.eventId));

// ---- what a picture is of
assert.deepEqual(objectOf({ detections: [{ label: 'person', trackId: 3 }] } as never, { type: 'clip', label: 'vehicle', parentTrackId: 9 }), { label: 'vehicle', trackId: 9 });
assert.deepEqual(objectOf({ detections: [{ label: 'person', trackId: 3 }] } as never, { type: 'clip', label: 'clip', parentTrackId: 3 }), { label: 'person', trackId: 3 }, 'one of no name: by its track');

// ---- from a recorded moment
{
  const found = await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') });
  assert.equal(found.mode, 'look');
  assert.deepEqual(ids(found), ['two', 'red-walk', 'red-2', 'kind-only'], 'the most alike first, no person nor animal, not the moment itself');
  assert.deepEqual(found.scoreBand, [0.92, 0.97]);
  assert.deepEqual(found.matches.map((m) => [m.trackId, m.kind]), [[2, 'look'], [9, 'look'], [7, 'look'], [1, 'look']], 'the car of the moment that is alike');
  assert.deepEqual(found.events.map((e) => e.id).sort(), ['kind-only', 'red-2', 'red-walk', 'two']);
  assert.equal(JSON.stringify(found.events).includes('"clipEmbedding":'), false, 'no vectors go to the page');
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { minScore: 0.965 })), ['two', 'red-walk']);
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { minScore: 0.1 })), ids(found), 'never under the band');
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { precision: 0.5 })), ['two', 'red-walk', 'red-2']);
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { cameraIds: ['yard'] })), ['red-walk', 'red-2', 'kind-only']);
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { cameraIds: [] })), []);
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { startMs: at(30), endMs: at(75) })), ['red-walk', 'kind-only']);
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { limit: 1 })), ['two']);
  assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') }, { filter: { favoritesOnly: true } as never })), []);
}
// a car seen while somebody walks by can be asked for itself
assert.equal(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-walk') }))[0], 'red-2');
// one of two cars: the one named; both when none is; another segment by its own
assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('two', 0, 1) })), ['two:1']);
const second = ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('two', 0, 2) }, { precision: 1 }));
assert.deepEqual([second[0], second.includes('two:1')], ['red-walk', false]);
const both = ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('two') }, { precision: 1 }));
assert.deepEqual([both.length, both.includes('two:1'), both.includes('red-walk')], [second.length + 1, true, true]);
assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('two', 1) })), ['two']);
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', event: from('two', 0, 77) })).reason, 'no-vectors', 'two cars and a track of neither: not guessed');
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1', 0, 77) })).mode, 'look', 'the only one there');
// animals and classes of modules have a wider band
assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'animal', event: from('dog-1') })), ['dogs', 'dog-2'], 'a moment of two of them once');
assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'сумка', event: from('bag-1') })), ['bag-2']);
// nothing of the class there, no such moment, nothing to start from
assert.equal((await nvr.searchSimilarQuery({ label: 'animal', event: from('red-1') })).reason, 'no-vectors');
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', event: from('gone') })).reason, 'no-vectors');
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle' })).reason, 'unsupported');

// ---- from a picture, and from a place marked on one
const picture = new Uint8Array(execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x120', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1']));
{
  const found = await nvr.searchSimilarQuery({ label: 'vehicle', image: picture });
  assert.deepEqual([found.mode, ids(found)[0], found.origin], ['look', 'red-1', undefined]);
  // what the model got: a square with the car whole in the middle, gray above and below
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input: embedded.at(-1)! });
  assert.equal(raw.length, 320 * 320 * 3);
  const pixel = (x: number, y: number) => [...raw.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3)];
  for (const y of [4, 315]) for (const c of pixel(160, y)) assert.ok(Math.abs(c - 114) < 6, `gray at ${y}: ${pixel(160, y)}`);
  for (const x of [3, 316]) assert.ok(pixel(x, 160)[0]! > 200 && pixel(x, 160)[1]! < 40, `the car's ends are there: ${pixel(x, 160)}`);

  const store = (nvr as unknown as { store: { addTrace(id: string, ticks: unknown[]): void } }).store;
  store.addTrace('red-1', [
    { tMs: at(0) + 1000, world: [{ id: 1, label: 'vehicle', box: [0.1, 0.3, 0.3, 0.2] }, { id: 4, label: 'person', box: [0.7, 0.2, 0.1, 0.5] }, { id: 5, label: 'vehicle', box: [0.5, 0.1, 0.05, 0.04] }], attrs: [] },
  ]);
  const marked = (area: { x: number; y: number; width: number; height: number }, label = 'vehicle') => nvr.searchSimilarQuery({ label, image: picture, marked: { cameraId: 'gate', atMs: at(0) + 1200, area } });
  const ran = embedded.length;
  const cut: unknown[] = [];
  (nvr as unknown as { recordedPicture: (...args: unknown[]) => Promise<undefined> }).recordedPicture = async (...args) => void cut.push(args[3]);
  const door = await marked({ x: 0.15, y: 0.35, width: 0.1, height: 0.1 });
  assert.deepEqual([door.origin, embedded.length], [{ eventId: 'red-1', segment: 0, trackId: 1 }, ran], 'a door of the car is marked: the car tracked there, no model runs');
  assert.deepEqual(ids(door), ['two', 'red-walk', 'red-2', 'kind-only']);
  // a car too far to be filed, a person where a car is asked for, an empty place: the picture itself
  for (const area of [{ x: 0.5, y: 0.1, width: 0.05, height: 0.04 }, { x: 0.7, y: 0.2, width: 0.1, height: 0.5 }, { x: 0.9, y: 0.9, width: 0.05, height: 0.05 }]) {
    const other = await marked(area);
    assert.deepEqual([other.mode, other.origin, ids(other)[0]], ['look', undefined, 'red-1']);
  }
  assert.equal(embedded.length, ran + 3);
  assert.deepEqual(cut, [[0.5, 0.1, 0.05, 0.04]].map(([x, y, width, height]) => ({ x, y, width, height })), 'the car too far is cut out of the recording by its own box, the person is not');
}
// a model that filed nothing here, a plugin that fails, none at all, a broken picture
answer = { embedding: RED_CAR, embeddingModel: 'another-model' };
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', image: picture })).reason, 'model-mismatch');
answer = { embedding: [], embeddingModel: MODEL };
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', image: picture })).reason, 'no-embedder');
encoders = 0;
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', image: picture })).reason, 'no-embedder');
encoders = 1;
answer = { embedding: RED_CAR, embeddingModel: MODEL };
assert.equal((await nvr.searchSimilarQuery({ label: 'vehicle', image: new Uint8Array([1, 2, 3]) })).mode, 'none');

// ---- the assistant
{
  const ctx = { userId: 'u1', role: 'admin', language: 'ru', timezone: 'Europe/Moscow' } as never;
  const ask = (input: Record<string, unknown>) => nvr.callAssistantTool('similar_events', input, ctx);
  type Told = { asked: { kind: string }; count: number; results: { id: string; camera: string; score: number; track?: number }[]; note: string };
  const told = await ask({ event: 'red-1' });
  assert.equal(told.error, undefined);
  const content = told.content as Told;
  assert.equal(content.asked.kind, 'vehicle', 'the only kind of the event');
  assert.deepEqual(content.results.map((r) => [r.id, r.camera, r.track, r.score]), [['two', 'Ворота', 2, 1], ['red-walk', 'Двор', 9, 1], ['red-2', 'Двор', 7, 0.8]]);
  assert.deepEqual(told.references?.map((r) => r.id), ['two', 'red-walk', 'red-2']);
  assert.deepEqual(((await ask({ event: 'red-1', precision: 0 })).content as Told).results.length, 4);
  assert.deepEqual(((await ask({ event: 'red-1', camera: 'Ворота' })).content as Told).results.map((r) => r.id), ['two']);
  // a car of the second segment is found by its track, and asked for in it
  assert.deepEqual(((await ask({ event: 'two', kind: 'vehicle', track: 5 })).content as Told).results.map((r) => r.id), ['two']);
  assert.match((await ask({ event: 'not-a-car', kind: 'vehicle' })).error ?? '', /no such vehicle.*animal/);
  assert.equal(((await ask({ event: 'not-a-car' })).content as Told).asked.kind, 'animal', 'people go by re-ID, there is none of this one');
  assert.match((await ask({ event: 'two', track: 77 })).error ?? '', /has no such vehicle/);
  assert.match((await ask({ event: 'nope' })).error ?? '', /No event/);
  assert.match((await ask({})).error ?? '', /event is required/);
}

// ---- a deleted event takes its pictures
await nvr.deleteEvents(['two']);
assert.deepEqual(ids(await nvr.searchSimilarQuery({ label: 'vehicle', event: from('red-1') })), ['red-walk', 'red-2', 'kind-only']);

console.log('looks.spec: OK');
process.exit(0);
