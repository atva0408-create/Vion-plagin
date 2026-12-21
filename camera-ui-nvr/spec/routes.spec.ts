import assert from 'node:assert/strict';
import { learnRoutes, movementOf, routeReasons } from '../src/route-patterns.js';
import { rateEvent, reviewEvents } from '../src/insights.js';
import { Store } from '../src/store.js';

const start = Date.parse('2026-03-19T13:00:00Z');
const detect = (time: number, reverse = false) => ({
  label: 'person',
  score: 0.91,
  moving: true,
  firstSeen: time,
  lastSeen: time + 10_000,
  path: { enterX: reverse ? 0.86 : 0.13, enterY: 0.1, exitX: reverse ? 0.13 : 0.86, exitY: 0.5 },
});
const movement = movementOf([[detect(start)]], start, start + 30000)!;
const reversed = movementOf([[detect(start, true)]], start, start + 30000)!;
const days = Array.from({ length: 48 }, (_, i) => ({ date: String(i % 4), movement }));
const model = learnRoutes(days);
assert.deepEqual(routeReasons(model, movement), []);
assert.equal(routeReasons(model, reversed).length, 1);
assert.deepEqual(routeReasons(model, { ...reversed, label: 'animal' }), []);
assert.equal(routeReasons(model, { ...movement, elapsed: 120000 }).length, 1);
assert.equal(learnRoutes(days.slice(0, 30)).size, 0);
assert.equal(learnRoutes(days.map((x) => ({ ...x, date: 'one' }))).size, 0);
assert.ok(!movementOf([[{ ...detect(start), score: 0.1 }]], start, start + 20000));
assert.ok(!movementOf([[{ ...detect(start), path: { enterX: 9 } }]], start, start + 20000));
const store = new Store(':memory:');
const insert = store.sql.prepare("INSERT INTO events (id,camera_id,start_ms,end_ms,state,data) VALUES(?,?,?,?,'ended',?)");
for (const id of ['one', 'two']) {
  const add = (tag: string, at: number, reverse: boolean) => {
    insert.run(id + tag, id, at, at + 30_000, JSON.stringify({ types: ['person'], segments: [{ detections: [detect(at, reverse)] }] }));
  };
  for (let i = 0; i < 48; i++) add('prior' + i, start - (1 + (i % 4)) * 86400000 + i * 60_000, id === 'two');
  add('test', start, true);
}
const result = await reviewEvents(store.sql, {
  cameras: ['one', 'two'].map((id) => ({ id, name: id })),
  from: start,
  to: start + 3600000,
  timezone: 'UTC',
  unusualOnly: true,
});
assert.deepEqual(
  result.profiles.map((p) => p.routeOutliers),
  [1, 0],
);
assert.deepEqual(
  result.matches.map((e) => e.cameraId),
  ['one'],
);
assert.equal(result.matches[0].anchor, start + 3000);
assert.deepEqual(
  result.profiles.map((p) => [p.unusualRoutes, p.prolongedTracks]),
  [
    [1, 0],
    [0, 0],
  ],
);
const cameras = ['one', 'two'].map((id) => ({ id, name: id }));
const report = async () =>
  (await reviewEvents(store.sql, { cameras, from: start, to: start + 3600000, timezone: 'UTC', unusualOnly: false })).profiles.map((p) => p.adjusted);
for (let i = 0; i < 2; i++) rateEvent(store.sql, 'twoprior' + i, 'routine', false, cameras);
rateEvent(store.sql, 'twoprior2', 'routine', true, cameras);
assert.deepEqual(await report(), [0, 0]);
rateEvent(store.sql, 'twoprior2', 'routine', false, cameras);
assert.deepEqual(await report(), [0, 1]);
rateEvent(store.sql, 'twoprior3', 'important', false, cameras);
assert.deepEqual(await report(), [0, 0]);
rateEvent(store.sql, 'twoprior3', 'clear', false, cameras);
assert.deepEqual(await report(), [0, 1]);
assert.ok('error' in rateEvent(store.sql, 'missing', 'routine', false, cameras));
store.close();
console.log('routes.spec: distinct camera baselines, unusual direction, movement duration, cold start and invalid tracks OK');
