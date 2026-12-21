import assert from 'node:assert/strict';
import { samples, pairViews } from '../src/synopsis.js';
import type { Part } from '../src/synopsis.js';
function clip(id: string, x: number, cam = 'door', base = 40) {
  const frames = new Uint8Array(96 * 54 * 9).fill(base);
  if (x >= 0) for (let f = 0; f < 9; f++) for (let y = 8; y < 30; y++) for (let i = 0; i < 8; i++) frames[f * 96 * 54 + y * 96 + x + i + f] = 180;
  const part = { event: { id, cameraId: cam }, at: parseInt(id) * 600000, file: 'fixture' } as Part;
  return samples(part, frames);
}
const left = clip('1', 8);
const right = clip('2', 65);
assert.equal(left.length, 1);
assert.equal(right.length, 1);
assert.equal(clip('3', -1).length, 0);
const pairs = pairViews([...left, ...right]);
assert.equal(pairs.length, 1);
assert.equal(pairs[0].vertical, true);
assert.equal(pairs[0].first.part.event.id, '1');
assert.ok(pairs[0].cut > 240 && pairs[0].cut < 650);
assert.equal(pairViews([...left, ...clip('2', 10)]).length, 0);
assert.equal(pairViews([...left, ...clip('1', 65)]).length, 0);
assert.equal(pairViews([...left, ...clip('2', 65, 'lift')]).length, 0);
assert.equal(pairViews([...left, ...clip('2', 65, 'door', 130)]).length, 0);
assert.equal(pairViews([...left, ...right, ...clip('3', 68)]).length, 1);
console.log('synopsis.spec: independent motion, crossing, duplicate, different camera and background rejection OK');
