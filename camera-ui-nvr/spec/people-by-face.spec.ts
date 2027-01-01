// The people search by what is usual on a camera and by the face, through the real NVR plugin class: strangers of one
// camera are alike by its light and background and must not fill the list; who lives in front of a camera is found; a
// moment of the same face is found in other clothes and on a camera without re-ID; somebody else's face is not them.
// Run: npx tsx spec/people-by-face.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import VionNvr from '../src/index.js';
import { looksAmong, usualScale } from '../src/people.js';
import { FaceMoments, mostDifferent } from '../src/same-face.js';

import type { DatabaseSync } from 'node:sqlite';

const DIM = 512;
const NOW = Date.now();
const MINUTE = 60_000;
let seed = 7;
// mulberry32: of a plain linear generator the vectors of 128 numbers repeat each other in part
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
};
const unit = (v: number[]) => {
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
};
const noise = () => unit(Array.from({ length: DIM }, random));
const mix = (...parts: [number[], number][]) => unit(Array.from({ length: DIM }, (_, i) => parts.reduce((sum, [v, w]) => sum + v[i]! * w, 0)));
const cos = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

const dir = mkdtempSync(join(tmpdir(), 'nvr-people-face-'));
const noop = () => undefined;
const logger = { log: noop, warn: noop, error: console.error, debug: noop, attention: noop, trace: noop };
const api = {
  storagePath: dir,
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: { getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
  proxy: { createProxy: () => ({}) },
};
const nvr = new VionNvr(logger as never, api as never, { values: {}, getValue: async () => undefined, setValue: async () => undefined } as never);

interface Seen {
  trackId: number;
  clothes?: number[];
  face?: number[];
  name?: string;
  /** how well the embedder read the face; not known for events of before 0.25.37 */
  quality?: number;
}
let minutes = 0;
async function seen(id: string, cameraId: string, people: Seen[], at = NOW - 3 * 86_400_000 + ++minutes * 10 * MINUTE): Promise<void> {
  const attributes = people
    .filter((p) => p.face)
    .map((p) => ({ type: 'face', label: p.name ?? 'unknown', confidence: 0.9, parentTrackId: p.trackId, embedding: p.face, embeddingModel: 'face-test', ...(p.quality === undefined ? {} : { passage: { quality: p.quality } }) }));
  const personEmbeddings = people.filter((p) => p.clothes).map((p) => ({ trackId: p.trackId, embedding: p.clothes, embeddingModel: 'reid-test' }));
  const segment = {
    firstSeen: at,
    lastSeen: at + 4000,
    zones: [],
    detections: people.map((p) => ({ label: 'person', score: 0.9, trackId: p.trackId })),
    attributes,
    ...(personEmbeddings.length ? { personEmbeddings } : {}),
  };
  const event = {
    id,
    cameraId,
    state: 'ended',
    startTime: at,
    endTime: at + 5000,
    lastUpdate: at + 5000,
    types: ['object'],
    triggers: [],
    segmentIndex: 0,
    segments: [segment],
  };
  await nvr.ingestDetectionEvent(cameraId, 'segment-end' as never, event as never);
}
const from = (eventId: string, trackId?: number) => ({ event: { eventId, segment: 0, ...(trackId === undefined ? {} : { trackId }) } });
const MIDDLE = { minScore: 0.4 };

// ------------------------------------------------------------ what is usual on a camera
{
  const light = noise();
  const person = noise();
  // the hall: every picture shares its light, two strangers of it are alike by about a half
  const inHall = (look: number[]) => mix([light, 1], [look, 1]);
  const strangers = Array.from({ length: 40 }, () => inHall(noise()));
  for (const [i, clothes] of strangers.entries()) await seen(`hall-${i}`, 'hall', [{ trackId: 1, clothes }]);
  const asked = inHall(person);
  await seen('hall-them', 'hall', [{ trackId: 1, clothes: asked }]);
  for (let i = 0; i < 20; i++) await seen(`yard-${i}`, 'yard', [{ trackId: 1, clothes: mix([light, 0.25], [noise(), 1]) }]);
  const there = mix([light, 0.1], [person, 0.62], [noise(), 1]);
  await seen('yard-them', 'yard', [{ trackId: 1, clothes: there }]);
  const usual = strangers.map((one) => cos(one, asked));
  assert.ok(Math.min(...usual) > 0.4 - 0.2 && usual.filter((s) => s > 0.4).length > 30, 'by the cosines alone nearly every stranger of the hall is over the bar');
  assert.ok(usual.filter((s) => s > cos(there, asked)).length > 30, 'and most are more alike than the person on the other camera');

  const found = await nvr.searchSimilarQuery(from('hall-them', 1), MIDDLE);
  assert.equal(found.matches[0]?.eventId, 'yard-them', 'the person on the other camera comes first');
  assert.ok(found.matches.length <= 4, `strangers of the camera asked from do not fill the list (${found.matches.length})`);
  assert.deepEqual(found.scoreBand, [0.3, 0.5]);
  assert.deepEqual(found.searched, { people: 62, cameras: ['hall', 'yard'], without: [] }, 'it says what was looked through');
  const nobody = await nvr.searchSimilarQuery(from('hall-them', 1), { ...MIDDLE, cameraIds: ['hall', 'street'] });
  assert.deepEqual([nobody.searched?.people, nobody.searched?.cameras, nobody.searched?.without], [41, ['hall'], ['street']], 'and where nobody is filed');
}

// ------------------------------------------------------------ who lives in front of the camera is most of what it sees
{
  const light = noise();
  const resident = noise();
  const home = (look: number[], turn = 0.45) => mix([light, 0.5], [look, 1], [noise(), turn]);
  for (let i = 0; i < 90; i++) await seen(`home-${i}`, 'home', [{ trackId: 1, clothes: home(resident) }]);
  for (let i = 0; i < 30; i++) await seen(`guest-${i}`, 'home', [{ trackId: 1, clothes: home(noise()) }]);
  const found = await nvr.searchSimilarQuery(from('home-0', 1), { ...MIDDLE, cameraIds: ['home'], limit: 200 });
  const them = found.matches.filter((m) => m.eventId.startsWith('home-')).length;
  assert.ok(them >= 80, `the resident is found, though they are the most usual there (${them} of 89)`);
  assert.ok(found.matches.length - them <= 2, 'and their guests are not');
}

// the looks of a camera: one often seen counts once; too few of them tell nothing
{
  const a = Float32Array.from(noise());
  const b = Float32Array.from(noise());
  assert.equal(looksAmong([a, a, b, a]).length, 2);
  assert.equal(usualScale(a, new Map([['few', [a, b]]])).size, 0, 'a camera with a few looks is read as it is');
}

// ------------------------------------------------------------ the same face
{
  const face = noise();
  const other = noise();
  const red = noise();
  const blue = noise();
  const sameFace = () => mix([face, 1], [noise(), 0.6]); // about 0.73 among themselves
  await seen('face-gate', 'gate', [{ trackId: 5, clothes: red, face: sameFace() }]);
  await seen('face-coat', 'gate', [{ trackId: 6, clothes: blue, face: sameFace() }]); // another day, other clothes
  await seen('face-panel', 'panel', [{ trackId: 7, face: sameFace() }]); // a camera without re-ID
  await seen('face-twin', 'gate', [{ trackId: 8, clothes: mix([red, 1], [noise(), 0.3]), face: other }]); // dressed alike, somebody else
  await seen('face-back', 'gate', [{ trackId: 9, clothes: mix([red, 1], [noise(), 0.3]) }]); // dressed alike, no face seen
  const ids = (r: { matches: { eventId: string }[] }) => r.matches.map((m) => m.eventId);

  const found = await nvr.searchSimilarQuery(from('face-gate', 5), { ...MIDDLE, cameraIds: ['gate', 'panel'] });
  assert.deepEqual([...ids(found).slice(0, 2)].sort(), ['face-coat', 'face-panel'], 'the same face first, whatever they wear and without re-ID');
  assert.deepEqual(ids(found).slice(2), ['face-back'], 'then the clothes; a face that is somebody else’s is not them');
  assert.deepEqual(found.matches.map((m) => [m.kind, m.cameraId, m.trackId]).sort(), [
    ['face', 'gate', 6],
    ['face', 'panel', 7],
    ['person', 'gate', 9],
  ]);
  assert.ok(
    found.matches.slice(0, 2).every((m) => m.score >= 0.5 && m.time > 0),
    'as sure as the scale goes, with the time of the moment',
  );
  assert.equal(found.searched?.byFace, true);
  assert.deepEqual(found.events.map((e) => e.id).sort(), ['face-back', 'face-coat', 'face-panel'], 'their events come along');

  // from a camera without re-ID: nothing could be asked from there
  const panel = await nvr.searchSimilarQuery(from('face-panel'), MIDDLE);
  assert.deepEqual([panel.mode, ids(panel).sort()], ['person', ['face-coat', 'face-gate']]);
  // the cameras and the time asked for are kept to
  assert.deepEqual(ids(await nvr.searchSimilarQuery(from('face-panel'), { ...MIDDLE, cameraIds: ['panel'] })), []);
  assert.deepEqual(ids(await nvr.searchSimilarQuery(from('face-panel'), { ...MIDDLE, startMs: NOW })), []);
  assert.deepEqual(ids(await nvr.searchSimilarQuery(from('face-panel'), { ...MIDDLE, cameraIds: [] })), []);

  // somebody the recorder named: their moments of that name, less alike too, none of another name
  const turned = mix([face, 0.5], [noise(), 1]); // about 0.4 with their other pictures: under the bar of two faces
  await seen('named-a', 'gate', [{ trackId: 11, face: sameFace(), name: 'P1' }]);
  await seen('named-side', 'gate', [{ trackId: 12, face: turned, name: 'P1' }]);
  await seen('unnamed-side', 'gate', [{ trackId: 13, face: mix([face, 0.5], [noise(), 1]) }]);
  await seen('named-brother', 'gate', [{ trackId: 14, face: sameFace(), name: 'P2' }]);
  const named = ids(await nvr.searchSimilarQuery(from('named-a', 11), { ...MIDDLE, limit: 50 }));
  assert.ok(named.includes('named-side') && named.includes('face-gate'), 'the name the recorder gave, and the same face without a name');
  assert.ok(!named.includes('unnamed-side') && !named.includes('named-brother'), 'not a weak likeness without a name, not another name');

  // two people of one moment, nobody chosen: the faces of both are asked for
  await seen('two', 'gate', [
    { trackId: 21, face: sameFace() },
    { trackId: 22, face: mix([other, 1], [noise(), 0.5]) },
  ]);
  const both = ids(await nvr.searchSimilarQuery(from('two'), MIDDLE));
  assert.ok(both.includes('face-gate') && both.includes('face-twin'));

  // a deleted event is not found by its face
  await nvr.deleteEvents(['face-coat']);
  assert.ok(!ids(await nvr.searchSimilarQuery(from('face-gate', 5), MIDDLE)).includes('face-coat'));
  assert.equal((await nvr.getNvrFeatures()).peopleByFace, true);
}

const idsOf = (r: { matches: { eventId: string }[] }) => r.matches.map((m) => m.eventId);

// ------------------------------------------------------------ a poor picture of the face does not send the person away
{
  const face = noise();
  const clothes = noise();
  const dressed = () => mix([clothes, 1], [noise(), 0.3]);
  const sharp = () => mix([face, 1], [noise(), 0.5]);
  // read from a smear, or another person's: nothing in common with the face
  const nobody = () => {
    const other = noise();
    return mix([other, 1], [face, -cos(other, face) - 0.3]);
  };
  const cameraIds = ['poor-a', 'poor-b'];
  await seen('sharp', 'poor-a', [{ trackId: 1, clothes: dressed(), face: sharp(), quality: 0.95 }]);
  await seen('no-face', 'poor-b', [{ trackId: 1, clothes: dressed() }]);
  await seen('poor', 'poor-b', [{ trackId: 1, clothes: dressed(), face: nobody(), quality: 0.4 }]);
  await seen('before', 'poor-b', [{ trackId: 1, clothes: dressed(), face: nobody() }]);
  await seen('another', 'poor-b', [{ trackId: 1, clothes: dressed(), face: nobody(), quality: 0.95 }]);
  const all = await nvr.searchSimilarQuery(from('sharp', 1), { cameraIds });
  assert.deepEqual(idsOf(all).slice(0, 2).sort(), ['no-face', 'poor'], 'dressed the same: the unreadable face says nothing against them');
  assert.deepEqual(idsOf(all).slice(2), ['before'], 'two clear faces this unlike are two people; of a picture nobody rated there is a doubt: last');
  assert.equal(all.matches[2]!.score, 0.3, 'and no surer than the least');
  assert.deepEqual(idsOf(await nvr.searchSimilarQuery(from('sharp', 1), { ...MIDDLE, cameraIds })).sort(), ['no-face', 'poor'], 'not there when asked for more than that');
  // asked from the poor one: it says as little there
  const back = await nvr.searchSimilarQuery(from('poor', 1), { ...MIDDLE, cameraIds });
  assert.ok(['sharp', 'no-face'].every((id) => idsOf(back).includes(id)), 'the other way round the same');
  // those there is a doubt about take only the places nobody else wants
  for (let i = 0; i < 6; i++) await seen(`doubt-${i}`, 'poor-b', [{ trackId: 1, clothes: mix([clothes, 1], [noise(), 0.1]), face: nobody() }]);
  const short = idsOf(await nvr.searchSimilarQuery(from('sharp', 1), { cameraIds, limit: 4 }));
  assert.deepEqual([short.slice(0, 2).sort(), short.slice(2).every((id) => id.startsWith('doubt-') || id === 'before')], [['no-face', 'poor'], true], 'the sure ones first');
  assert.deepEqual(idsOf(await nvr.searchSimilarQuery(from('sharp', 1), { cameraIds, limit: 2 })).sort(), ['no-face', 'poor']);
}

// ------------------------------------------------------------ who passes every day does not fill the page with their face
{
  const face = noise();
  const today = noise();
  const sameFace = () => mix([face, 1], [noise(), 0.5]);
  for (let i = 0; i < 60; i++) await seen(`daily-${i}`, 'door', [{ trackId: 1, clothes: noise(), face: sameFace() }]);
  await seen('today', 'door', [{ trackId: 1, clothes: mix([today, 1], [noise(), 0.2]), face: sameFace() }]);
  for (let i = 0; i < 5; i++) await seen(`behind-${i}`, `yard-${i}`, [{ trackId: 1, clothes: mix([today, 1], [noise(), 0.2]) }]);
  const cameraIds = ['door', 'yard-0', 'yard-1', 'yard-2', 'yard-3', 'yard-4'];
  const found = await nvr.searchSimilarQuery(from('today', 1), { ...MIDDLE, cameraIds, limit: 40 });
  assert.equal(found.matches.length, 40, 'a full page');
  assert.equal(idsOf(found).filter((id) => id.startsWith('behind-')).length, 5, 'the cameras that saw them today from behind are on it');
  assert.equal(found.matches[0]!.kind, 'face', 'the face goes first');
  assert.deepEqual(new Set(found.events.map((e) => e.id)), new Set(idsOf(found)), 'the events of the moments shown, no others');
  const few = await nvr.searchSimilarQuery(from('today', 1), { ...MIDDLE, cameraIds, limit: 4 });
  assert.deepEqual(few.matches.map((m) => m.kind), ['face', 'face', 'person', 'person'], 'a half of a small one');

  // strangers dressed a little alike are not worth the place of a face
  for (let i = 0; i < 30; i++) await seen(`passer-${i}`, 'yard-5', [{ trackId: 1, clothes: mix([today, 0.36], [noise(), 1]) }]);
  const wide = await nvr.searchSimilarQuery(from('today', 1), { cameraIds: [...cameraIds, 'yard-5'], limit: 40 });
  assert.ok(wide.matches.every((m) => m.score >= 0.4), 'the least sure only where a place is left');

  // the events of other times and cameras are not read: a resident has thousands of them
  const store = (nvr as unknown as { store: { event: (id: string) => unknown } }).store;
  const read = store.event.bind(store);
  let reads = 0;
  store.event = (id) => (reads++, read(id));
  await nvr.searchSimilarQuery(from('today', 1), { ...MIDDLE, cameraIds, startMs: NOW + MINUTE });
  await nvr.searchSimilarQuery(from('today', 1), { ...MIDDLE, cameraIds: ['yard-0'] });
  assert.ok(reads <= 6, `only what is asked for is read (${reads} events)`);
  store.event = read;
}

// ------------------------------------------------------------ a face late in a long event is found at its own time
{
  const face = noise();
  const sameFace = () => mix([face, 1], [noise(), 0.5]);
  const at = NOW - 20 * MINUTE;
  await seen('asked-late', 'long-a', [{ trackId: 1, face: sameFace() }], NOW - 200 * MINUTE);
  const part = (firstSeen: number, seenFace?: number[]) => ({
    firstSeen,
    lastSeen: firstSeen + 4000,
    zones: [],
    detections: [{ label: 'person', score: 0.9, trackId: 1 }],
    attributes: seenFace ? [{ type: 'face', label: 'unknown', confidence: 0.9, parentTrackId: 1, embedding: seenFace, embeddingModel: 'face-test' }] : [],
  });
  const start = at - 170 * MINUTE; // goes on for three hours, the face is seen at its end
  const long = { id: 'long', cameraId: 'long-b', state: 'ended', startTime: start, endTime: at + 5000, lastUpdate: at + 5000, types: ['object'], triggers: [] };
  await nvr.ingestDetectionEvent('long-b', 'end' as never, { ...long, segments: [part(start), part(at, sameFace())] } as never);
  const when = (startMs: number, endMs: number) => nvr.searchSimilarQuery(from('asked-late', 1), { cameraIds: ['long-b'], startMs, endMs });
  const found = await when(at - MINUTE, at + MINUTE);
  assert.deepEqual(found.matches.map((m) => [m.eventId, m.segment, m.time]), [['long', 1, at]]);
  assert.deepEqual(idsOf(await when(start - MINUTE, start + MINUTE)), [], 'and not when the event began');

  // filed by a version that did not say when, and read from the database anew
  const own = nvr as unknown as { store: { sql: DatabaseSync }; sameFace: FaceMoments };
  own.store.sql.exec("UPDATE face_sightings SET ts = NULL WHERE event_id = 'long'");
  own.sameFace = new FaceMoments(own.store.sql);
  assert.deepEqual(idsOf(await when(at - MINUTE, at + MINUTE)), ['long'], 'before 0.25.37, too');

  // a damaged row is passed over
  await seen('damaged', 'long-b', [{ trackId: 1, face: sameFace() }], at);
  own.store.sql.exec("UPDATE face_sightings SET vec = zeroblob(509) WHERE event_id = 'damaged'");
  own.sameFace = new FaceMoments(own.store.sql);
  assert.deepEqual(idsOf(await when(at - MINUTE, at + MINUTE)), ['long']);
}

// ------------------------------------------------------------ faces filed after the newest events were deleted
{
  const face = noise();
  const sameFace = () => mix([face, 1], [noise(), 0.5]);
  await seen('kept', 'rows', [{ trackId: 1, face: sameFace() }]);
  for (let i = 0; i < 450; i++) await seen(`newest-${i}`, 'rows', [{ trackId: 1, face: noise() }]);
  await nvr.searchSimilarQuery(from('kept', 1), { cameraIds: ['rows'] }); // everything is read
  await nvr.deleteEvents(Array.from({ length: 450 }, (_, i) => `newest-${i}`));
  // the table gives their row numbers to the next faces
  for (let i = 0; i < 12; i++) await seen(`again-${i}`, 'rows', [{ trackId: 1, face: sameFace() }]);
  const found = idsOf(await nvr.searchSimilarQuery(from('kept', 1), { cameraIds: ['rows'] }));
  assert.equal(found.filter((id) => id.startsWith('again-')).length, 12, 'found without a restart');
}

// so many faces that the pictures of a person are too many: those that differ most are asked with
{
  const sides = [noise(), noise(), noise()].map((side) => Float32Array.from(side));
  const pictures = sides.flatMap((side) => Array.from({ length: 10 }, () => Float32Array.from(mix([[...side], 1], [noise(), 0.3]))));
  const asked = mostDifferent(pictures, 3);
  assert.deepEqual(asked.map((one) => Math.floor(pictures.indexOf(one) / 10)).sort(), [0, 1, 2], 'one of each side');
  assert.equal(mostDifferent(pictures, 64), pictures);
}

try {
  rmSync(dir, { recursive: true, force: true });
} catch {
  // Windows keeps the open database
}
console.log('people by face: ok');
process.exit(0);
