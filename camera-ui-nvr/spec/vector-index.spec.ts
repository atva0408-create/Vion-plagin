// The compact index of the searches over the archive (src/vector-index.ts): with few vectors every one is a candidate
// (the searches stay exact), the time and camera filters hold, near vectors are found among many, the candidates of
// clustered vectors and of CLIP's text-to-picture cosines hold what a full scan ranks first, a search gives way to the
// recorder and rows removed under it do not shift it, and removing, replacing, packing and growing keep the rows right.
// Run: npx tsx spec/vector-index.spec.ts
import assert from 'node:assert/strict';

import { VectorIndex } from '../src/vector-index.js';

let seed = 12345;
function random(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
}
function gaussian(): number {
  return Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
}
function unit(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  return v.map((x) => x / n);
}
function randomUnit(d: number): Float32Array {
  return unit(Float32Array.from({ length: d }, gaussian));
}
function near(v: Float32Array, noise: number): Float32Array {
  return unit(v.map((x) => x + noise * gaussian()));
}
function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// ---- few vectors: every one passes, so the searches built on it stay exact
{
  const index = new VectorIndex(512, 8);
  for (let i = 1; i <= 100; i++) index.add(i, randomUnit(512), 1000 + i, i % 2 ? 'door' : 'lift');
  assert.equal(index.count, 100, 'grown past its first capacity of 8');
  const all = (await index.candidates(randomUnit(512), 2000)).sort((a, b) => a - b);
  assert.deepEqual(all, Array.from({ length: 100 }, (_, i) => i + 1));
  // the filters: a time window and the cameras
  const window = await index.candidates(randomUnit(512), 2000, { fromMs: 1011, toMs: 1020 });
  assert.deepEqual(window.sort((a, b) => a - b), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  const lift = await index.candidates(randomUnit(512), 2000, { cameraIds: new Set(['lift']) });
  assert.equal(lift.length, 50);
  assert.ok(lift.every((row) => row % 2 === 0));
  assert.deepEqual(await index.candidates(randomUnit(512), 2000, { cameraIds: new Set(['nowhere']) }), [], 'a camera never seen: none');
  // exactly k when more pass, and those k are the nearest: none left out is nearer than one taken, but for the int8
  // rounding (a few thousandths)
  const vectors = new Map<number, Float32Array>();
  const index2 = new VectorIndex(64);
  for (let i = 1; i <= 300; i++) {
    const v = randomUnit(64);
    vectors.set(i, v);
    index2.add(i, v, i, 'cam');
  }
  for (let q = 0; q < 30; q++) {
    const query = randomUnit(64);
    const taken = new Set(await index2.candidates(query, 7));
    assert.equal(taken.size, 7);
    const farthestTaken = Math.min(...[...taken].map((row) => dot(query, vectors.get(row)!)));
    const nearestLeft = Math.max(...[...vectors.keys()].filter((row) => !taken.has(row)).map((row) => dot(query, vectors.get(row)!)));
    assert.ok(farthestTaken >= nearestLeft - 0.01, `query ${q}: took one at ${farthestTaken}, left one at ${nearestLeft}`);
  }
}

// ---- near vectors are found among many
{
  const index = new VectorIndex(512);
  const query = randomUnit(512);
  for (let i = 1; i <= 20_000; i++) index.add(i, randomUnit(512), i, 'cam');
  const planted = Array.from({ length: 10 }, (_, i) => 100_000 + i);
  // as alike as the same person or thing seen twice: cosine about 0.6-0.8
  planted.forEach((row) => index.add(row, near(query, 0.04), row, 'cam'));
  const found = new Set(await index.candidates(query, 200));
  assert.deepEqual(
    planted.filter((row) => !found.has(row)),
    [],
    'every planted neighbour among 200 of 20 010',
  );
}

// ---- clustered vectors (people and things look alike in groups): the candidates hold what a full scan ranks first
{
  const index = new VectorIndex(512);
  const centers = Array.from({ length: 50 }, () => randomUnit(512));
  const vectors = new Map<number, Float32Array>();
  for (let i = 1; i <= 20_000; i++) {
    const v = near(centers[i % 50], 0.06);
    vectors.set(i, v);
    index.add(i, v, i, 'cam');
  }
  let hits = 0;
  let wanted = 0;
  for (let q = 0; q < 20; q++) {
    const query = near(centers[(q * 7) % 50], 0.06);
    const top = [...vectors.entries()]
      .sort((a, b) => dot(query, b[1]) - dot(query, a[1]))
      .slice(0, 50)
      .map(([row]) => row);
    const candidates = new Set(await index.candidates(query, 2000));
    hits += top.filter((row) => candidates.has(row)).length;
    wanted += top.length;
  }
  const recall = hits / wanted;
  assert.ok(recall >= 0.98, `the best 50 of a full scan among 2000 candidates: ${recall}`);
}

// ---- a search by description: CLIP's text-to-picture cosines lie close (the background 0.15 +- 0.04, a hundred real
// matches 0.28-0.36); among 60 000 pictures the candidates hold what a full scan ranks first. The signs of the vectors
// alone kept 42 of the 50 best of 100 000 here.
{
  const D = 512;
  /** A unit vector at cosine `rho` to `t`, the rest random. */
  const withCos = (t: Float32Array, rho: number) => {
    const r = randomUnit(D);
    const p = dot(r, t);
    const o = unit(r.map((x, i) => x - p * t[i]));
    const s = Math.sqrt(1 - rho * rho);
    return t.map((x, i) => rho * x + s * o[i]);
  };
  const text = randomUnit(D);
  const index = new VectorIndex(D);
  const scores: [number, number][] = [];
  for (let i = 1; i <= 60_000; i++) {
    const v = withCos(text, i <= 100 ? 0.28 + 0.08 * random() : Math.max(-0.9, Math.min(0.9, 0.15 + 0.04 * gaussian())));
    index.add(i, v, i, 'cam');
    scores.push([i, dot(text, v)]);
  }
  const best = scores.sort((a, b) => b[1] - a[1]).slice(0, 50).map(([row]) => row);
  const taken = new Set(await index.candidates(text, 2000));
  const kept = best.filter((row) => taken.has(row)).length;
  assert.ok(kept >= 49, `the 50 best of a full scan among 2000 candidates of 60 000: ${kept}`);

  // ---- the search gives way to the recorder while it scores: other work runs before it ends
  let turns = 0;
  let going = true;
  const spin = () => {
    turns++;
    if (going) setImmediate(spin);
  };
  setImmediate(spin);
  await index.candidates(text, 2000);
  going = false;
  assert.ok(turns >= 3, `the recorder had ${turns} turns during a search of 60 000 vectors`);

  // ---- rows removed while a search scores do not shift it: the slots are packed after, every row answered is real
  const searching = index.candidates(text, 2000);
  for (let i = 1; i <= 40_000; i++) index.remove(i);
  const answered = await searching;
  assert.ok(answered.every((row) => Number.isInteger(row) && row >= 1 && row <= 60_000), 'only rows that were held');
  assert.ok(index.slots <= 20_000, `packed once the search ended: ${index.slots} slots`);
  const after = new Set(await index.candidates(text, 30_000));
  assert.equal(after.size, 20_000);
  assert.ok([...after].every((row) => row > 40_000), 'the rows kept are the right ones');
}

// ---- removing, replacing, packing, the old rows going
{
  const index = new VectorIndex(256, 16);
  const vec = randomUnit(256);
  for (let i = 1; i <= 5000; i++) index.add(i, vec, i, i % 3 ? 'a' : 'b');
  index.add(7, randomUnit(256), 7, 'b');
  assert.equal(index.count, 5000, 'a row added again is replaced, not doubled');
  for (let i = 1; i <= 4000; i++) if (i % 2) index.remove(i);
  index.remove(999_999);
  assert.equal(index.count, 3000);
  // 5001 slots (row 7 added again left one dead); a quarter of them removed, they were packed
  assert.ok(index.slots < 5001, `packed: ${index.slots} slots`);
  const rows = new Set(await index.candidates(vec, 10_000));
  assert.equal(rows.size, 3000);
  assert.ok(!rows.has(1) && rows.has(2) && rows.has(4001), 'packed, the rows kept are the right ones');
  // after packing a row is still found and removed by its id
  index.remove(4002);
  assert.ok(!new Set(await index.candidates(vec, 10_000)).has(4002));
  assert.equal(index.removeBefore(4500), 2000 - 1 + 499, 'the even rows under 4000 but 4002 went before, then 4001-4499');
  assert.equal(Math.min(...(await index.candidates(vec, 10_000))), 4500);
  // the memory of a million CLIP vectors, as sized here: a quarter of the 2 GB they took as float32
  const big = new VectorIndex(512, 1_000_000);
  assert.ok(big.bytes < 540 * 2 ** 20, `${big.bytes} bytes for a million`);
}

// ---- scores read by camera, the vectors counted and sampled by camera
{
  const index = new VectorIndex(64, 16);
  const asked = randomUnit(64);
  const towards = (share: number) => {
    const other = randomUnit(64);
    return Float32Array.from(asked, (x, i) => x * share + other[i]! * Math.sqrt(1 - share * share));
  };
  // the camera asked from: 300 strangers alike by its light; the other one: one picture less alike, and worth more there
  for (let i = 1; i <= 300; i++) index.add(i, towards(0.6), i, 'hall');
  index.add(1000, towards(0.45), 1000, 'yard');
  assert.ok(!(await index.candidates(asked, 50)).includes(1000), 'by the scores as they are one camera takes every place');
  const scale = new Map([['hall', { factor: 0.5, shift: -0.1 }]]);
  assert.ok((await index.candidates(asked, 50, {}, scale)).includes(1000), 'read by camera the other one is among them');
  assert.deepEqual([...index.countByCamera()], [['hall', 300], ['yard', 1]]);
  assert.deepEqual([...index.countByCamera({ fromMs: 200, toMs: 999 })], [['hall', 101]]);
  assert.deepEqual([...index.countByCamera({ cameraIds: new Set(['yard', 'street']) })], [['yard', 1]]);
  const sample = index.sample(40);
  assert.deepEqual([sample.get('hall')!.length, sample.get('yard')!.length], [40, 1], 'no more than asked of each');
  const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
  assert.ok(Math.abs(dot(sample.get('yard')![0]!, asked) - 0.45) < 0.25, 'the vectors themselves');
  index.remove(1000);
  assert.ok(!index.sample(40).has('yard') && !index.countByCamera().has('yard'), 'none of a removed row');
}

// ---- every row alike enough to one of several queries
{
  const index = new VectorIndex(128, 16);
  const kept = Array.from({ length: 6000 }, () => randomUnit(128));
  kept.forEach((vec, i) => index.add(i + 1, vec, i, i % 2 ? 'a' : 'b'));
  for (let i = 1; i <= 500; i++) index.remove(i);
  const queries = Array.from({ length: 40 }, () => randomUnit(128));
  const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
  const filter = { fromMs: 1000, toMs: 5000, cameraIds: new Set(['a', 'nowhere']) };
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 1);
  const found = await index.above(queries, 0.25, filter);
  clearInterval(timer);
  const exact = kept.flatMap((vec, i) => (i >= 1000 && i <= 5000 && i % 2 && Math.max(...queries.map((q) => dot(q, vec))) >= 0.25 ? [i + 1] : []));
  const rows = new Set(found.map((hit) => hit.rowid));
  assert.ok(exact.length > 100 && exact.filter((row) => rows.has(row)).length >= exact.length * 0.98, `${rows.size} rows found, ${exact.length} exactly`);
  assert.ok(found.every((hit) => hit.cameraId === 'a' && Math.abs(hit.score - Math.max(...queries.map((q) => dot(q, kept[hit.rowid - 1]!)))) < 0.01));
  assert.ok(longest < 200, `gives way: ${Math.round(longest)} ms at once`);
}

console.log('vector-index.spec: exact when few, filters, near vectors, recall on clusters and on CLIP text cosines, gives way, removed under a search, remove/replace/pack/old rows, size — ok');
