// What the archive page shows first, through the real plugin class: one picture per event instead of its whole folder,
// the scan of the events in portions that leave the process to the recording and the pictures, and the faces' pictures.
// Run: npx tsx spec/pictures.spec.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import VionNvr from '../src/index.js';

import type { FaceStore } from '../src/faces.js';
import type { Store } from '../src/store.js';
import type { RecordedEvent } from '../src/types.js';

const noop = () => undefined;
interface Internals {
  store: Store;
  faces: FaceStore;
  thumbDir(cameraId: string, eventId: string): string;
  memberPicture(eventId: string): Promise<Uint8Array | undefined>;
}
const api = {
  storagePath: mkdtempSync(join(tmpdir(), 'nvr-pictures-')),
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: { assistantAccess: async () => ({ allowed: false }), getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
};
const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr({ log: noop, warn: noop, error: console.error, debug: noop, attention: noop, trace: noop } as never, api as never, storage as never);
const internals = nvr as unknown as Internals;

function pictures(eventId: string, files: Record<string, number[]>): void {
  const dir = internals.thumbDir('cam', eventId);
  mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), new Uint8Array(bytes));
}
const bytes = (data?: Uint8Array) => (data ? [...data] : undefined);

// ------------------------------------------------------------- the first picture

pictures('ev', {
  'event.jpg': [1],
  'card-0.jpg': [2],
  'strip-0.jpg': [3],
  'strip-2.jpg': [4],
  'attr-0%3Aface.0.jpg': [5],
  'card-3.jpg': [],
  'trace-config.json': [9],
});
const all = await nvr.getEventThumbnails('cam', 0, 'ev');
assert.equal(all.partial, undefined, 'asked as before: every picture');
assert.deepEqual([bytes(all.event), bytes(all.cards?.['0']), bytes(all.strips?.['0']), bytes(all.strips?.['2']), bytes(all.attributes?.['0:face.0'])], [[1], [2], [3], [4], [5]]);
assert.equal(Object.keys(all.cards ?? {}).length, 1, 'an empty file is no picture');

const cover = (segments: unknown, id = 'ev') => nvr.getEventThumbnails('cam', 0, id, { cover: segments as number[] });
assert.deepEqual(await cover([0, 2]), { partial: true, cards: { 0: new Uint8Array([2]) } });
assert.deepEqual(await cover([1, 3, 2, 0]), { partial: true, strips: { 2: new Uint8Array([4]) } }, 'the first segment that has one, its strip when there is no card');
assert.deepEqual(await cover([7]), { partial: true, event: new Uint8Array([1]) }, 'none of them: the scene');
assert.deepEqual(await cover([]), { partial: true, event: new Uint8Array([1]) }, 'an event without segments');
// what a caller may send is not a file name
assert.deepEqual(await cover(['../../secret', -1, 1.5, null, {}, 0]), { partial: true, cards: { 0: new Uint8Array([2]) } });
assert.deepEqual(await cover([...Array(60).keys()].map((i) => i + 100).concat(0)), { partial: true, event: new Uint8Array([1]) }, 'no more than 50 segments are looked at');
assert.equal((await cover('0')).partial, undefined, 'not a list: as before');

pictures('crops', { 'attr-face.jpg': [6] });
const crops = await cover([0], 'crops');
assert.equal(crops.partial, undefined, 'nothing a card shows: everything there is, so that nothing is asked for twice');
assert.deepEqual(bytes(crops.attributes?.face), [6]);
assert.deepEqual(await nvr.getEventThumbnails('cam', 0, 'no-such'), {});
assert.deepEqual(await cover([0], 'no-such'), {});

// ------------------------------------------- the scan leaves the process to others

const T0 = 1_700_000_000_000;
const event = (i: number): RecordedEvent =>
  ({ id: `e${i}`, cameraId: 'cam', state: 'ended', startTime: T0 + Math.floor(i / 3) * 1000, endTime: T0 + i * 1000 + 500, lastUpdate: T0, types: [i % 2 ? 'person' : 'car'], triggers: [], segments: [] }) as unknown as RecordedEvent;
const COUNT = 1000;
for (let i = 0; i < COUNT; i++) internals.store.upsertEvent(event(i));

// three events start in each millisecond, so portions and pages end among them
const reads: number[] = [];
let inOneTurn = 0;
let worst = 0;
const store = internals.store as unknown as Record<string, (opts: { limit: number }) => unknown[]>;
for (const name of ['events', 'eventDigests']) {
  const read = store[name].bind(internals.store);
  store[name] = (opts) => {
    reads.push(opts.limit);
    worst = Math.max(worst, ++inOneTurn);
    setImmediate(() => (inOneTurn = 0));
    return read(opts);
  };
}
const stats = await nvr.getEventStats([]);
assert.deepEqual([stats.total, stats.byType, stats.capped], [COUNT, { car: 500, person: 500 }, false], 'every event once');
assert.ok(reads.length >= 10 && Math.max(...reads) <= 100, `in portions (${reads.length} reads, up to ${Math.max(...reads)})`);
assert.equal(worst, 1, 'the loop turns between two portions');
reads.length = 0;
const people = await nvr.getEventStats([], { types: ['person'] });
assert.equal(people.total, 500);
assert.ok(Math.max(...reads) <= 100);

for (const opts of [{}, { types: ['person'] }]) {
  const seen: string[] = [];
  let before: number | undefined;
  for (let page = 0; page < 200; page++) {
    const res = await nvr.getEvents({ ...opts, limit: 40, before });
    seen.push(...res.events.map((e) => e.id));
    before = res.events.at(-1)?.startTime;
    if (!res.hasMore) break;
  }
  const wanted = Array.from({ length: COUNT }, (_, i) => i).filter((i) => !opts.types || i % 2);
  assert.equal(new Set(seen).size, seen.length, 'no event twice');
  assert.equal(seen.length, wanted.length, 'and none lost between two pages');
}
reads.length = 0;
await nvr.getEvents({ limit: 40 });
assert.deepEqual(reads, [41], 'a page without a filter reads itself and one event more');

// ---------------------------------------------------- a window with many events

{
  // long and short events, some still going on, several cameras, ties: every page is what a plain filter gives
  const ids = ['w1', 'w2', 'w3'];
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const FROM = T0 + 100_000_000;
  const made = Array.from({ length: 600 }, (_, i) => {
    const startTime = FROM + random(400) * 1000;
    const active = i % 97 === 0;
    return { ...event(0), id: `w${i}`, cameraId: ids[random(3)], startTime, endTime: active ? undefined : startTime + (i % 20 ? random(5000) : 200_000), state: active ? 'active' : 'ended' } as unknown as RecordedEvent;
  });
  for (const one of made) internals.store.upsertEvent(one);
  const sql: string[] = [];
  const db = internals.store.sql as unknown as { prepare: (text: string) => unknown };
  const prepare = db.prepare.bind(db);
  db.prepare = (text) => (sql.push(text), prepare(text));
  for (let round = 0; round < 300; round++) {
    const startMs = FROM + random(400) * 1000;
    const opts = { cameraIds: ids.slice(0, 1 + random(3)), startMs, endMs: random(2) ? startMs + random(200) * 1000 : undefined, before: random(3) ? undefined : startMs + random(300) * 1000, limit: [3, 20, 100][random(3)] };
    const wanted = made
      .filter((one) => opts.cameraIds.includes(one.cameraId) && (one.state === 'active' || one.endTime! >= startMs) && one.startTime <= (opts.endMs ?? Infinity) && one.startTime < (opts.before ?? Infinity))
      .sort((one, other) => other.startTime - one.startTime);
    // a full page takes the events tied with its last one as well
    const lastMs = wanted[opts.limit - 1]?.startTime ?? -Infinity;
    const page = internals.store.events(opts);
    assert.deepEqual(page.map((row) => row.id).sort(), wanted.filter((one) => one.startTime >= lastMs).map((one) => one.id).sort(), JSON.stringify(opts));
    assert.ok(page.slice(0, opts.limit).every((row, i, rows) => !i || rows[i - 1].start_ms >= row.start_ms), 'newest first');
  }
  sql.length = 0;
  assert.equal(internals.store.events({ cameraIds: ids, startMs: FROM + 200_000, limit: 5 }).length >= 5, true);
  assert.ok(sql.some((text) => text.includes('ORDER BY')) && !sql.some((text) => text.includes('NOT INDEXED')), 'a page of a busy day does not read the whole day');
  db.prepare = prepare;
}

// ----------------------------------------------- the mosaic takes the scene alone

internals.store.upsertEvent({ ...event(0), id: 'ev' });
assert.deepEqual(bytes(await internals.memberPicture('ev')), [1]);
assert.equal(await internals.memberPicture('crops'), undefined);

// ------------------------------------------------------------------- the faces

const vector = [1, 0, 0, 0];
const add = (id: string, jpeg?: Uint8Array) =>
  internals.faces.addUnknown({ cameraId: 'cam', eventId: id, seg: 0, attr: 0, ts: T0, model: 'm', embedding: vector, confidence: 0.9, jpeg });
add('f1', new Uint8Array([7]));
add('f2');
const meta = await nvr.listUnknownFaceMeta();
assert.equal(meta.length, 2);
const thumbs = await nvr.getUnknownFaceThumbnails([...meta.map((face) => face.id), 'no-such']);
assert.deepEqual(Object.values(thumbs).map((data) => [...data]), [[7]], 'a face without a picture has no entry');
await nvr.enrollFace('Анна', new Uint8Array([8])).catch(noop);
await nvr.enrollCluster('Анна', [meta.find((face) => thumbs[face.id])!.id]);
const [profile] = await nvr.listKnownFaces();
assert.equal(profile.name, 'Анна');
assert.deepEqual(bytes(profile.thumbnail), [7]);

console.log('pictures.spec: the first picture alone, scans in portions, pages without gaps, faces with their pictures — ok');
process.exit(0);
