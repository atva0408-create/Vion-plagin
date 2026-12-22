// Who was at a place (visits.ts): the boxes a camera tracked against a place marked on its picture. In front of a small
// thing, inside a large yard, past it at the edge; a step aside and back; the tracker's new number for the same person;
// a car that stands through many events; two people at once; a face read before the place; an event without a trace.
// Run: npx tsx spec/visits.spec.ts
import assert from 'node:assert/strict';

import { atPlace, joinVisits, publicVisit, visitsOfSegments, visitsOfTrace } from '../src/visits.js';

import type { VisitTick } from '../src/visits.js';

const T = 1_700_000_000_000;
const ALL = [T - 1e9, T + 1e9] as const;
const PHONE = { x: 0.5, y: 0.5, width: 0.04, height: 0.03 };
const YARD = { x: 0.3, y: 0.3, width: 0.5, height: 0.6 };
type Box = [number, number, number, number];
const FRONT: Box = [0.45, 0.2, 0.15, 0.6];
const AWAY: Box = [0.05, 0.2, 0.15, 0.6];
const tick = (s: number, objects: [number, string, Box, string?][], attrs?: VisitTick['attrs']): VisitTick => ({
  tMs: T + s * 1000,
  world: objects.map(([id, label, box, state]) => ({ id, label, box, state: state ?? 'moving' })),
  ...(attrs ? { attrs } : {}),
});
const run = (from: number, to: number, id: number, box: Box, label = 'person', state?: string) =>
  Array.from({ length: (to - from) * 2 + 1 }, (_, i) => tick(from + i / 2, [[id, label, box, state]]));
const times = (visits: { fromMs: number; toMs: number }[]) => visits.map((v) => [(v.fromMs - T) / 1000, (v.toMs - T) / 1000]);

// at the place: covering a small one, being inside a large one; not a sleeve at its edge
assert.ok(atPlace({ x: 0.45, y: 0.2, width: 0.15, height: 0.6 }, PHONE) > 0.99);
assert.ok(atPlace({ x: 0.4, y: 0.4, width: 0.1, height: 0.3 }, YARD) > 0.99);
assert.ok(atPlace({ x: 0.22, y: 0.4, width: 0.09, height: 0.3 }, YARD) < 0.2);
assert.equal(atPlace({ x: 0, y: 0, width: 0.1, height: 0.1 }, PHONE), 0);

// past, at, away again: one visit with its times; two boxes the same instant are two people
{
  const visits = visitsOfTrace('e', [...run(0, 5, 1, AWAY), ...run(5.5, 9, 1, FRONT), ...run(9.5, 12, 1, AWAY)], PHONE, ...ALL);
  assert.deepEqual(times(visits), [[5.5, 9]]);
  assert.equal(visits[0].label, 'person');
  const pair = joinVisits(visitsOfTrace('e', [0, 1, 2].map((s) => tick(s, [[1, 'person', FRONT], [2, 'person', FRONT]])), PHONE, ...ALL));
  assert.equal(pair.length, 2, 'two at once are not one');
}

// a step aside for a few seconds is the same visit, a minute away is another
{
  const near = visitsOfTrace('e', [...run(0, 5, 1, FRONT), ...run(6, 12, 1, AWAY), ...run(13, 15, 1, FRONT)], PHONE, ...ALL);
  assert.deepEqual(times(near), [[0, 15]]);
  const far = visitsOfTrace('e', [...run(0, 5, 1, FRONT), ...run(6, 60, 1, AWAY), ...run(61, 65, 1, FRONT)], PHONE, ...ALL);
  assert.deepEqual(times(joinVisits(far)), [[61, 65], [0, 5]], 'newest first');
}

// the clearest moment is shown, not the first that touches the place
{
  const visits = visitsOfTrace('e', [tick(0, [[1, 'person', [0.5, 0.48, 0.05, 0.08]]]), tick(1, [[1, 'person', FRONT]]), tick(2, [[1, 'person', [0.5, 0.48, 0.05, 0.08]]])], PHONE, ...ALL);
  assert.equal(visits[0].bestMs, T + 1000);
  assert.deepEqual(visits[0].box, { x: 0.45, y: 0.2, width: 0.15, height: 0.6 });
}

// the tracker lost the person and found them under another number on the same spot; the same number in the next event;
// another person there a minute later, and one of another name at once, stay apart
{
  const again = joinVisits([...visitsOfTrace('a', run(0, 5, 1, FRONT), PHONE, ...ALL), ...visitsOfTrace('a', run(9, 14, 2, FRONT), PHONE, ...ALL)]);
  assert.deepEqual(times(again), [[0, 14]]);
  const next = joinVisits([...visitsOfTrace('a', run(0, 5, 7, FRONT), PHONE, ...ALL), ...visitsOfTrace('b', run(100, 110, 7, FRONT), PHONE, ...ALL)]);
  assert.deepEqual(times(next), [[0, 110]]);
  const elsewhere: Box = [0.52, 0.45, 0.15, 0.5];
  const anew = joinVisits([...visitsOfTrace('a', run(0, 5, 1, FRONT), PHONE, ...ALL), ...visitsOfTrace('b', run(100, 110, 1, elsewhere), PHONE, ...ALL)]);
  assert.equal(anew.length, 2, 'the number of a tracker that began anew is not the same person');
  const other = joinVisits([...visitsOfTrace('a', run(0, 5, 1, FRONT), PHONE, ...ALL), ...visitsOfTrace('b', run(65, 70, 2, FRONT), PHONE, ...ALL)]);
  assert.equal(other.length, 2);
  const face = (id: number, label: string) => [{ type: 'face', label, parent: id }];
  const anna = visitsOfTrace('a', [...run(0, 5, 1, FRONT), tick(5, [[1, 'person', FRONT]], face(1, 'Анна'))], PHONE, ...ALL);
  const ivan = visitsOfTrace('a', [...run(8, 12, 2, FRONT), tick(12, [[2, 'person', FRONT]], face(2, 'Иван'))], PHONE, ...ALL);
  assert.deepEqual(joinVisits([...anna, ...ivan]).map((v) => v.name), ['Иван', 'Анна']);
}

// a face read before the person came to the place names the visit; a weak or unknown one does not
{
  const early = [tick(0, [[1, 'person', AWAY]], [{ type: 'face', label: 'Анна', parent: 1 }]), ...run(1, 4, 1, FRONT)];
  assert.equal(visitsOfTrace('e', early, PHONE, ...ALL)[0].name, 'Анна');
  const weak = [tick(0, [[1, 'person', AWAY]], [{ type: 'face', label: 'Анна', parent: 1, weak: 'confidence' }, { type: 'face', label: 'unknown', parent: 1 }]), ...run(1, 4, 1, FRONT)];
  assert.equal(visitsOfTrace('e', weak, PHONE, ...ALL)[0].name, undefined);
  const car = [tick(0, [[3, 'vehicle', FRONT]], [{ type: 'plate', label: 'A123BC', parent: 3 }]), ...run(1, 2, 3, FRONT, 'vehicle')];
  assert.equal(visitsOfTrace('e', car, PHONE, ...ALL)[0].plate, 'A123BC');
}

// a parked car in every event of the day is one visit that stood still, whatever number it has; one that came is not still
{
  const parked = [0, 3600, 7200].flatMap((s, i) => visitsOfTrace(`e${i}`, run(s, s + 10, 10 + i, FRONT, 'vehicle', 'stationary'), PHONE, ...ALL));
  const joined = joinVisits(parked);
  assert.deepEqual(times(joined), [[0, 7210]]);
  assert.equal(joined[0].still, true);
  const came = visitsOfTrace('e', [...run(0, 2, 1, FRONT, 'vehicle'), ...run(3, 9, 1, FRONT, 'vehicle', 'stationary')], PHONE, ...ALL);
  assert.equal(came[0].still, undefined);
  const left = visitsOfTrace('e', [...run(0, 6, 1, FRONT, 'vehicle', 'stationary'), ...run(7, 9, 1, FRONT, 'vehicle')], PHONE, ...ALL);
  assert.equal(left[0].still, undefined, 'one that drove off is not a parked one');
}

// only the time asked: a visit that began before it is told from its start
assert.deepEqual(times(visitsOfTrace('e', run(0, 20, 1, FRONT), PHONE, T + 5000, T + 10_000)), [[5, 10]]);

// what is not a tick is passed over
assert.deepEqual(visitsOfTrace('e', [{}, { tMs: 'x' }, { tMs: T, world: [{ id: 1, label: 'person', box: [1, 2] }, {}] as never }, { tMs: T, world: 5 as never }], PHONE, ...ALL), []);

// an event that kept no trace: its boxes, said as rough; one without boxes tells nothing
{
  const box = { x: 0.45, y: 0.2, width: 0.15, height: 0.6 };
  const segments = [{ firstSeen: T, lastSeen: T + 5000, thumbnailAt: T + 2000, detections: [{ label: 'person', box }, { label: 'animal' }, { label: 'vehicle', box: { x: 0, y: 0, width: 0.1, height: 0.1 } }] }];
  const rough = visitsOfSegments('old', segments, PHONE, ...ALL);
  assert.equal(rough.length, 1);
  assert.equal(rough[0].rough, true);
  assert.equal(rough[0].bestMs, T + 2000);
  assert.deepEqual(visitsOfSegments('old', segments, PHONE, T + 10_000, T + 20_000), []);
  assert.deepEqual(Object.keys(publicVisit(rough[0])).sort(), ['bestMs', 'box', 'eventId', 'fromMs', 'label', 'rough', 'toMs']);
}

console.log('visits: ok');
