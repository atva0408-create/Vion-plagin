// The faces nobody was matched to: put together by person, offered for confirmation when they are probably somebody
// known, and the enrolled pictures that do a person no good. Run: npx tsx spec/unknown-faces.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { FaceStore } from '../src/faces.js';

const SIZE = 256;
let noise = 32;
/** A picture of person `who` (0-31): so much of the person, the rest its own blur. Two such pictures are `part`² alike. */
function picture(who: number, part: number, of: Record<number, number> = {}): number[] {
  const vec = new Array<number>(SIZE).fill(0);
  vec[who] = part;
  for (const [other, share] of Object.entries(of)) vec[Number(other)] = share;
  const rest = 1 - vec.reduce((sum, value) => sum + value * value, 0);
  vec[noise++] = Math.sqrt(Math.max(0, rest));
  return vec;
}
const model = 'arcface-test';
const dir = () => mkdtempSync(join(tmpdir(), 'nvr-unknown-faces-'));
function open(db = new DatabaseSync(':memory:'), folder = dir()) {
  const faces = new FaceStore(db, folder);
  let tick = 0;
  const add = (embedding: number[], more: Partial<Parameters<FaceStore['addUnknown']>[0]> = {}) => {
    tick++;
    const face = { cameraId: 'cam', eventId: `e${tick}`, seg: 0, attr: 0, ts: tick, model, embedding, ...more };
    faces.addUnknown(face);
    return face;
  };
  const row = (face: { eventId: string; seg: number; attr: number }) =>
    db.prepare('SELECT * FROM unknown_faces WHERE event_id = ? AND seg = ? AND attr = ?').get(face.eventId, face.seg, face.attr) as
      { id: string; cluster_id: string | null; settled: number } | undefined;
  const group = (face: { eventId: string; seg: number; attr: number }) => row(face)?.cluster_id ?? undefined;
  return { db, faces, add, row, group, folder };
}

// ---------------------------------------------- one person is one group, though no two pictures are half alike
{
  const { add, group, faces } = open();
  const first = [add(picture(0, 0.69)), add(picture(0, 0.69)), add(picture(0, 0.69))];
  const key = group(first[0]);
  assert.ok(key && first.every((face) => group(face) === key), 'pictures 0.48 alike are one person');
  const poor = add(picture(0, 0.6));
  assert.equal(group(poor), key, 'a picture 0.41 like each of them is 0.5 like their mean');
  const stranger = add(picture(1, 0.69, { 0: 0.2 }));
  assert.equal(group(stranger), undefined, 'a stranger stays apart');

  // two halves of one person, apart until a picture shows that they are one
  const b = [add(picture(2, 0.7)), add(picture(2, 0.7))];
  assert.ok(group(b[0]));
  // ------------------------------------------ what the user took out stays out
  const out = faces.listUnknown().find((face) => face.timestamp === poor.ts)!;
  faces.removeFromCluster([out.id]);
  add(picture(0, 0.69));
  add(picture(0, 0.69));
  assert.equal(group(poor), undefined, 'a face taken out of its group is not put back by the next one');
  assert.equal(group(first[0]), key);
}

// ------------------------------------------ one person among the faces of another: taken out, they find each other
{
  const { add, group, row, faces } = open();
  const mixed = [add(picture(20, 0.7, { 21: 0.3 })), add(picture(20, 0.7, { 21: 0.3 })), add(picture(20, 0.3, { 21: 0.7 })), add(picture(20, 0.3, { 21: 0.7 }))];
  const key = group(mixed[0]);
  assert.ok(key && mixed.every((face) => group(face) === key), 'two people alike enough for one group');
  for (const face of mixed.slice(2)) faces.removeFromCluster([row(face)!.id]);
  const third = add(picture(21, 0.9, { 20: 0.1 }));
  assert.ok(group(third) && group(third) !== key);
  assert.deepEqual(mixed.slice(2).map(group), [group(third), group(third)], 'the other one is a group of their own');
  assert.deepEqual(mixed.slice(0, 2).map(group), [key, key]);

  // everybody taken out, one by one: they are all different people
  const { add: put, group: of, row: at, faces: store } = open();
  const pair = [put(picture(22, 0.9)), put(picture(22, 0.9))];
  assert.ok(of(pair[0]) && of(pair[0]) === of(pair[1]));
  for (const face of pair) store.removeFromCluster([at(face)!.id]);
  put(picture(22, 0.6));
  assert.ok(!of(pair[0]) || of(pair[0]) !== of(pair[1]), 'a group the user took apart does not come back');
}

// ---------------------------------------------- the passage: the later vector is the mean of more faces
{
  const { add, group, row, faces, folder } = open();
  const home = [add(picture(3, 0.75)), add(picture(3, 0.75))];
  const passer = add(picture(3, 0.45), { jpeg: Uint8Array.of(1) });
  assert.equal(group(passer), undefined, 'the first face of the passage says too little');
  const again = { ...passer, embedding: picture(3, 0.8), jpeg: Uint8Array.of(2) };
  assert.equal(faces.addUnknown(again), false, 'it is the same face');
  assert.equal(group(passer), group(home[0]), 'all faces of the passage together find their group');
  assert.deepEqual([...readFileSync(join(folder, 'unknown', `${row(passer)!.id}.jpg`))], [2], 'with the clearer picture');
  faces.addUnknown({ ...again, jpeg: Uint8Array.of(3) });
  assert.deepEqual([...readFileSync(join(folder, 'unknown', `${row(passer)!.id}.jpg`))], [2], 'the same vector again changes nothing');

  // the better vector shows that it is somebody the user does not want to be asked about
  const seller = add(picture(4, 0.95));
  faces.ignore([row(seller)!.id]);
  const back = add(picture(4, 0.4));
  assert.ok(row(back));
  faces.addUnknown({ ...back, embedding: picture(4, 0.9) });
  assert.equal(row(back), undefined, 'an ignored person is not collected');
}

// ---------------------------------------------- two tracks of one segment
{
  const { add, group } = open();
  const one = add(picture(5, 0.9), { eventId: 'x', attr: 0, seen: [1000, 4000] });
  const atOnce = add(picture(5, 0.9), { eventId: 'x', attr: 1, seen: [3000, 6000] });
  assert.equal(group(atOnce), undefined, 'two faces in the picture at once are two people');
  const after = add(picture(5, 0.9), { eventId: 'x', attr: 2, seen: [6500, 8000] });
  assert.ok(group(after), 'the tracker lost the person and found them again: one passage, one group');
  assert.ok(group(one) === group(after) || group(atOnce) === group(after));
  const untold = add(picture(5, 0.9), { eventId: 'y', attr: 0 });
  const unsure = add(picture(5, 0.9), { eventId: 'y', attr: 1 });
  assert.notEqual(group(unsure) ?? 'alone', group(untold), 'without the times two faces of a segment stay apart');
}

// ---------------------------------------------- a face nothing can be told from
{
  const { add, group } = open();
  const blurred = add(picture(6, 0.9), { quality: 0.55 });
  const blurredToo = add(picture(6, 0.9), { quality: 0.6 });
  assert.deepEqual([group(blurred), group(blurredToo)], [undefined, undefined], 'unreadable faces make no group');
  const clear = [add(picture(6, 0.9), { quality: 0.9 }), add(picture(6, 0.9), { quality: 0.9 })];
  assert.ok(group(clear[0]) && group(clear[0]) === group(clear[1]), 'and do not stand in the way of one');
}

// ---------------------------------------------- the faces kept by an earlier version
{
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE unknown_faces (id TEXT PRIMARY KEY, camera_id TEXT NOT NULL, event_id TEXT NOT NULL, seg INTEGER NOT NULL, attr INTEGER NOT NULL,
    ts INTEGER NOT NULL, model TEXT NOT NULL, vec BLOB NOT NULL, confidence REAL, cluster_id TEXT, ignored INTEGER NOT NULL DEFAULT 0, UNIQUE (event_id, seg, attr));
    CREATE TABLE face_images (id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT NOT NULL, vec BLOB NOT NULL, confidence REAL, created_at INTEGER NOT NULL);`);
  const old = (id: string, vec: number[], cluster: string | null, ignored = 0) =>
    db
      .prepare('INSERT INTO unknown_faces (id, camera_id, event_id, seg, attr, ts, model, vec, cluster_id, ignored) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, ?)')
      .run(id, 'cam', id, noise, model, new Uint8Array(Float32Array.from(vec).buffer), cluster, ignored);
  for (let i = 0; i < 5; i++) old(`a${i}`, picture(7, 0.69), null);
  old('b0', picture(8, 0.9), 'kept');
  old('b1', picture(9, 0.9), 'kept');
  old('c0', picture(10, 0.9), null);
  old('broken', [Number.NaN], null);
  old('hidden', picture(11, 0.9), null, 1);
  const { faces } = open(db);
  const cluster = (id: string) => (db.prepare('SELECT cluster_id AS c FROM unknown_faces WHERE id = ?').get(id) as { c: string | null }).c;
  assert.equal(cluster('a0'), null);
  await faces.settle();
  assert.ok(cluster('a0'));
  for (let i = 1; i < 5; i++) assert.equal(cluster(`a${i}`), cluster('a0'), 'the lonely faces of one person are one group now');
  assert.deepEqual([cluster('b0'), cluster('b1'), cluster('c0'), cluster('hidden')], ['kept', 'kept', null, null], 'a group of before is not taken apart');
  assert.equal(db.prepare('SELECT id FROM unknown_faces WHERE settled = 0').get(), undefined, 'once');
  // the user took one out: the next start leaves it alone
  faces.removeFromCluster(['a0']);
  await faces.settle();
  assert.equal(cluster('a0'), null);

  // stopped halfway, the rest waits for the next start
  for (let i = 0; i < 3; i++) old(`d${i}`, picture(12, 0.8), null);
  db.exec('UPDATE unknown_faces SET settled = 0');
  await faces.settle(() => true);
  await faces.settle();
  assert.ok(cluster('d0') && cluster('d0') === cluster('d2'));
}

// ---------------------------------------------- probably somebody known: said, not done
{
  const { add, group, faces } = open();
  for (let i = 0; i < 5; i++) faces.enroll('Анна', model, picture(13, 0.7), undefined);
  for (let i = 0; i < 5; i++) faces.enroll('Борис', model, picture(14, 0.7), undefined);
  faces.enroll('Вера', model, picture(15, 0.7), undefined);
  const seen = [add(picture(13, 0.68)), add(picture(13, 0.68))];
  const between = add(picture(13, 0.5, { 14: 0.5 }));
  const stranger = add(picture(16, 0.7));
  const weak = add(picture(15, 0.6));
  const list = new Map(faces.listUnknown().map((face) => [face.timestamp, face]));
  assert.ok(group(seen[0]));
  assert.equal(list.get(seen[0].ts)?.looksLike?.name, 'Анна', 'the group is probably Анна');
  assert.equal(list.get(seen[1].ts)?.looksLike?.name, 'Анна');
  assert.equal(list.get(between.ts)?.looksLike, undefined, 'about as much like two people: nobody');
  assert.equal(list.get(stranger.ts)?.looksLike, undefined);
  assert.equal(list.get(weak.ts)?.looksLike, undefined, 'one enrolled picture 0.42 like the face is not enough');
  assert.equal(faces.match([seen[0].embedding], model)[0]?.identity, 'Анна');
  assert.equal(faces.listUnknown().length, 5, 'nobody was named by it');
  assert.equal(faces.unknownSightings().find((face) => face.eventId === seen[0].eventId)?.looksLike, 'Анна');
}

// ---------------------------------------------- the enrolled pictures that do no good
{
  const { faces, db } = open();
  const jpeg = Uint8Array.of(1);
  for (let i = 0; i < 5; i++) faces.enroll('Анна', model, picture(17, 0.75), jpeg);
  for (let i = 0; i < 4; i++) faces.enroll('Борис', model, picture(18, 0.75), jpeg);
  assert.ok(faces.listKnown().every((person) => person.toReview === undefined), 'nothing to say about good pictures');
  const foreign = faces.enroll('Анна', model, picture(18, 0.75), jpeg);
  const odd = faces.enroll('Анна', model, picture(19, 0.75), jpeg);
  const unclear = faces.enroll('Анна', model, picture(17, 0.75), jpeg, 0.9, 0.6);
  const notes = Object.fromEntries(faces.images('Анна').map((image) => [image.id, [image.note, image.like]]));
  assert.deepEqual(notes[foreign], ['other', 'Борис']);
  assert.deepEqual(notes[odd], ['unlike', undefined]);
  assert.deepEqual(notes[unclear], ['unclear', undefined]);
  assert.equal(Object.values(notes).filter(([note]) => note).length, 3);
  assert.deepEqual(faces.listKnown().map((person) => [person.name, person.toReview]), [['Анна', 3], ['Борис', undefined]]);
  faces.removeImage('Анна', foreign);
  assert.equal(faces.listKnown()[0].toReview, 2);

  // one or two pictures: there is no telling which is the odd one
  faces.enroll('Вера', model, picture(20, 0.7), jpeg);
  faces.enroll('Вера', model, picture(21, 0.7), jpeg);
  assert.equal(faces.listKnown().find((person) => person.name === 'Вера')?.toReview, undefined);
  // the vectors of a model used before are not asked
  faces.enroll('Вера', 'newer', picture(20, 0.7), jpeg);
  db.prepare("UPDATE face_images SET created_at = created_at + 1000 WHERE model = 'newer'").run();
  assert.equal(faces.listKnown()[0].toReview, undefined);
}

console.log('unknown-faces.spec: one person is one group, what the user took apart stays apart, a likeness is offered and never used, bad pictures are told — ok');
