// Whom a face is given to. The server of VION 2.3.0 asks the recorder for the nearest people instead of a plain
// match: a face that passes the bar of two people and is about as close to both is given to neither, and a face
// that is nobody for sure still says whom it came closest to. Run: npx tsx spec/faces-nearest.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { FaceStore, SENSITIVITY } from '../src/faces.js';

const faces = new FaceStore(new DatabaseSync(':memory:'), mkdtempSync(join(tmpdir(), 'nvr-faces-nearest-')));
const model = 'arcface-test';
/** A face by how much it has of each of four looks. */
const face = (...parts: number[]): number[] => [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];

assert.deepEqual(faces.matchNearest([face(1)], model), [null], 'nobody is known yet');

faces.enroll('Анна', model, face(1), undefined);
// a second, poorer picture of Анна: a person is as close as their closest picture
faces.enroll('Анна', model, face(0.6, 0, 0, 0.8), undefined);
faces.enroll('Борис', model, face(0, 1), undefined);

// ------------------------------------------------- a clear face is named, as match() names it
assert.deepEqual(faces.matchNearest([face(1)], model), [{ identity: 'Анна', score: 1, runnerUp: 'Борис', runnerUpScore: 0 }]);
assert.deepEqual(faces.match([face(1)], model), [{ identity: 'Анна', score: 1 }]);

// clearly closer to one of two people who both pass the bar: named
const [leaning] = faces.matchNearest([face(1, 0.75)], model);
assert.equal(leaning?.identity, 'Анна');
assert.deepEqual([leaning?.score, leaning?.runnerUp, leaning?.runnerUpScore], [0.8, 'Борис', 0.6]);

// ------------------------------------------------- about as close to two people: given to neither
const [both] = faces.matchNearest([face(1, 0.98)], model);
assert.equal(both?.identity, undefined, 'a face that looks like both is not named');
assert.deepEqual(both, { closest: 'Анна', closestScore: 0.714, runnerUp: 'Борис', runnerUpScore: 0.7 });
assert.deepEqual(faces.match([face(1, 0.98)], model), [null], 'rescans must not undo the ambiguity guard');
// A near tie across the threshold is still ambiguous.
const [alone] = faces.matchNearest([face(0.46, 0.44, 0.7712)], model);
assert.deepEqual(alone, { closest: 'Анна', closestScore: 0.46, runnerUp: 'Борис', runnerUpScore: 0.44 });
assert.ok(alone!.closestScore! >= SENSITIVITY.balanced! && alone!.runnerUpScore! < SENSITIVITY.balanced!);

// ------------------------------------------------- nobody for sure: whom it came closest to
assert.deepEqual(faces.matchNearest([face(0.3, 0, 0.95)], model), [{ closest: 'Анна', closestScore: 0.301, runnerUp: 'Борис', runnerUpScore: 0 }]);
// the bar is the one of the chosen sensitivity
const [strict] = faces.matchNearest([face(1, 0, 1.7)], model, 'strict');
const [relaxed] = faces.matchNearest([face(1, 0, 1.7)], model, 'relaxed');
assert.deepEqual([strict?.identity, strict?.closest, relaxed?.identity], [undefined, 'Анна', 'Анна']);

// ------------------------------------------------- what cannot be compared is no answer, as before
assert.deepEqual(faces.matchNearest([face(1)], 'another-model'), [null]);
assert.deepEqual(faces.matchNearest([[], face(0, 1)], model), [null, { identity: 'Борис', score: 1, runnerUp: 'Анна', runnerUpScore: 0 }]);
assert.deepEqual(faces.matchNearest([[1], [1, 0, 0, 0, 0], face(NaN), face(Infinity), face(0)], model), [null, null, null, null, null]);

const query = face(0.55, 0.48, 0.68);
const match = () => faces.match([query], model)[0]?.identity;
assert.equal(match(), undefined, 'one strong reference with a credible competing profile');
faces.enroll('Анна', model, face(1), undefined);
assert.equal(match(), undefined, 'a duplicate reference does not count twice');
const second = faces.enroll('Анна', model, face(1, 0, 0.1), undefined);
assert.equal(match(), 'Анна', 'two different references outrank the competitor');
faces.removeImage('Борис', second);
assert.equal(match(), 'Анна', 'a mismatched profile must not remove a reference');
faces.removeImage('Анна', second);
assert.equal(match(), undefined, 'removed evidence is immediately forgotten');
faces.deleteFace('Борис');
assert.equal(match(), 'Анна');

// A weak match in a larger gallery needs three distinct supporting references.
const group = 'independent-crops';
const ref = (s: number) => face(s, Math.sqrt(1 - s * s));
const lookup = () => faces.matchNearest([face(1)], group)[0];
faces.enroll('A', group, ref(0.50), undefined);
faces.enroll('B', group, ref(0.40), undefined);
faces.enroll('A', group, ref(0.41), undefined);
faces.enroll('A', group, ref(0.405), undefined);
assert.equal(lookup()?.identity, undefined, 'second reference almost ties the competitor');
assert.equal(lookup()?.closest, 'A');
faces.enroll('A', group, ref(0.47), undefined);
assert.equal(lookup()?.identity, 'A', 'three separate views, with a clear second reference');
const sparse = 'two-against-one';
for (const s of [0.20, 0.47, 0.51, 0.47]) faces.enroll('A', sparse, ref(s), undefined);
faces.enroll('B', sparse, ref(0.40), undefined);
assert.equal(faces.match([face(1)], sparse)[0], null, 'a repeated second picture cannot provide the third vote');
faces.enroll('A', sparse, ref(0.82), undefined);
assert.equal(faces.match([face(1)], sparse)[0]?.identity, 'A', 'a clear lead remains available');

// Grouping can affect every subsequent enrollment or ignore, so abstain when evidence conflicts.
const db = new DatabaseSync(':memory:');
const queue = new FaceStore(db, mkdtempSync(join(tmpdir(), 'nvr-faces-review-')));
let tick = 0;
const add = (model: string, embedding: number[], eventId = 'e-' + tick, attr = 0) =>
  queue.addUnknown({ model, embedding, cameraId: 'cam', eventId, seg: 0, attr, ts: ++tick });
const pending = (model: string) => queue.listUnknown().filter((r) => r.embeddingModel === model);
add('sizes', [1, 0]);
add('sizes', [1, 0, 0]);
assert.ok(pending('sizes').every((r) => !r.clusterId), 'a common prefix cannot join incompatible embeddings');
queue.ignore([pending('sizes')[0].id]);
assert.ok(add('sizes', [1, 0]), 'ignored vectors of another size cannot suppress a face');
add('bridge', [1, 0]);
add('bridge', [0.6, 0.8]);
add('bridge', [0, 1]);
assert.ok(pending('bridge')[1].clusterId);
assert.equal(pending('bridge')[0].clusterId, undefined, 'one bridging picture cannot pull in a stranger');
add('good', [1, 0], 'multi');
add('good', [1, 0.1]);
add('good', [1, 0.2]);
const linked = pending('good')[0].clusterId;
assert.ok(linked && pending('good').every((r) => r.clusterId === linked));
add('good', [1, 0.15], 'multi', 1);
assert.equal(pending('good')[0].clusterId, undefined, 'different face slots from one segment stay separate');
add('tie', [1, 0]);
add('tie', [0, 1]);
add('tie', [1, 1]);
assert.ok(pending('tie').every((r) => !r.clusterId), 'near-tied groups need review');
const slot = { eventId: 'broken', seg: 0, attr: 0 };
for (const bad of [[], [0, 0], [1, NaN], [Infinity], [1e100], [1e-100]]) {
  assert.throws(() => queue.enroll('invalid', 'bad', bad, undefined), /embedding/i);
  assert.equal(add('bad', bad), false);
  queue.recordSighting(slot, 'bad', bad);
}
assert.equal(queue.sighting(slot), undefined);
assert.equal(queue.listKnown().length, 0);
add('legacy', [1, 0], slot.eventId);
db.prepare("UPDATE unknown_faces SET vec = x'010203' WHERE model = 'legacy'").run();
assert.ok(add('legacy', [1, 0]));
const [valid, broken] = pending('legacy');
assert.equal(broken.embedding, undefined);
assert.equal(valid.clusterId, undefined);
assert.deepEqual(queue.enrollUnknown('reviewed', [broken.id, valid.id, valid.id]).length, 1);
assert.equal(queue.listKnown()[0].imageCount, 1);
assert.equal(pending('legacy')[0].id, broken.id, 'retain unreadable rows for manual review');
assert.deepEqual(queue.rescan(), []);
db.close();

console.log('faces-nearest.spec: a clear face is named, a look-alike of two is not, a stranger says whom they came closest to — ok');
