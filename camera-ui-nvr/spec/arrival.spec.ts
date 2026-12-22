import assert from 'node:assert/strict';
import { PATCH } from '../src/gone.js';
import { placeHistory, OVERVIEW_H, OVERVIEW_W } from '../src/place.js';
import type { PlaceSources } from '../src/place.js';

const second = 1000;
const t = Date.UTC(2026, 11, 15);
const end = t + 600 * second;
const query = {
  place: { x: 0.25, y: 0.2, width: 0.2, height: 0.35 },
  mode: 'appeared' as const,
  liveArrival: true,
  atMs: end + 42 * 60 * second,
  fromMs: t,
  toMs: end + 42 * 60 * second,
};
const pixels = (count: number, kind: number) => Uint8Array.from({ length: count }, (_, i) => 70 + Math.round(50 * Math.sin(i * (0.25 + 0.12 * kind))));
const fixture = (state: (secs: number) => number, light: (secs: number) => number = () => 0): PlaceSources => ({
  recorded: () => [{ startMs: t, endMs: end }],
  look: async (ms) => {
    const sec = Math.floor((ms - t) / 2000) * 2;
    return { atMs: t + sec * second, patch: pixels(PATCH * PATCH, state(sec)), overview: pixels(OVERVIEW_H * OVERVIEW_W, light(sec)), colour: 8 };
  },
});
const fixed = fixture((s) => (s < 150 ? 0 : s < 170 ? 2 : 1));
const result = await placeHistory(fixed, query);
assert.equal(result.state, 'ok');
assert.equal(result.changes.length, 1);
assert(result.markedMs! < end);
assert(result.changes[0].beforeMs < t + 150 * second && result.changes[0].afterMs >= t + 170 * second);
assert(!result.changes[0].gap && result.changes[0].busy);
assert(result.looks < 70);
const alternating = (s: number) => ((s >= 250 && s < 335) || (s >= 400 && s < 490) ? 1 : 0);
const lamp = fixture((s) => (s < 150 ? 0 : 1 + alternating(s)), alternating);
const earlier = await placeHistory(lamp, query);
assert.equal(earlier.changes.length, 1);
assert(earlier.changes[0].afterMs < t + 165 * second);
for (const camera of [
  fixture((s) => (s >= 370 && s < 390 ? 2 : 1)),
  fixture((s) => 1 + alternating(s), alternating),
  fixture(
    (s) => Number(s < 280),
    (s) => Number(s < 280),
  ),
]) {
  assert.equal((await placeHistory(camera, query)).changes.length, 0);
}
const gap = await placeHistory(
  {
    ...fixed,
    recorded: () => [
      { startMs: t, endMs: t + 140 * second },
      { startMs: t + 202 * second, endMs: end },
    ],
  },
  query,
);
assert(gap.changes[0]?.gap);
assert.equal(gap.changes[0].busy, undefined);
assert.equal((await placeHistory({ ...fixed, recorded: () => [] }, query)).state, 'no-recording');
assert.equal((await placeHistory({ ...fixed, look: async () => undefined }, query)).state, 'unreadable');
console.log('arrival.spec: live gap, stable change, occlusion, lighting, camera turn and missing footage OK');
