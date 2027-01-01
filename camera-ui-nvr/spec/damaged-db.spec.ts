// A damaged nvr.db stopped the recording of every camera: the plugin did not start, or no file got a row. It is put
// aside whole, the recording goes on in a new database, and the rows that can be read follow, with their numbers.
// Run: npx tsx spec/damaged-db.spec.ts
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { API_EVENT } from '@camera.ui/sdk';

import { FaceStore } from '../src/faces.js';
import VionNvr from '../src/index.js';
import { PersonIndex } from '../src/people.js';
import { damageOf, DamageWatch, dropOld, putAside, Salvage, uncopied } from '../src/recovery.js';
import { SemanticIndex } from '../src/semantic.js';
import { Store } from '../src/store.js';

import type { RecordedEvent } from '../src/types.js';

const noop = () => undefined;
const PAGE = 4096;
const SEGMENTS = 4000;
const EVENTS = 1500;
const now = Date.now();
const from = now - 3 * 3_600_000;

const row = (i: number) => ({
  camera_id: 'cam1',
  role: 'high',
  start_us: (from + i * 2000) * 1000,
  end_us: (from + (i + 1) * 2000) * 1000,
  path: `cam1/2026-12-27/${from + i * 2000}-high.ts`,
  bytes: 1000 + i,
  codec: 'h264' as const,
  codec_string: 'avc1.640028',
  width: 1920,
  height: 1080,
  video_pid: 256,
  audio_pid: -1,
  keyframes: JSON.stringify(Array.from({ length: 30 }, (_, k) => [k * 188, k])),
});

/** The storage of a recorder that has worked for a while, its database whole. */
function recorded(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nvr-damaged-'));
  mkdirSync(join(dir, 'recordings'), { recursive: true });
  const store = new Store(join(dir, 'nvr.db'), join(dir, 'recordings'));
  new SemanticIndex(store.sql);
  new PersonIndex(store.sql);
  new FaceStore(store.sql, join(dir, 'faces'));
  store.setMeta('instance_id', 'this-recorder');
  store.sql.exec('BEGIN');
  for (let i = 0; i < SEGMENTS; i++) store.addSegment(row(i));
  for (let i = 0; i < EVENTS; i++) {
    const startTime = from + i * 5000;
    // some longer than a page: what they hold is on pages of its own
    const segments = [{ firstSeen: startTime, detections: [], note: 'x'.repeat(i % 50 ? 200 : 9000) }];
    store.upsertEvent({ id: `e${i}`, cameraId: 'cam1', state: 'ended', startTime, endTime: startTime + 2000, lastUpdate: startTime + 2000, types: ['person'], segments } as unknown as RecordedEvent);
  }
  store.sql.prepare('INSERT INTO faces (name, created_at, updated_at) VALUES (?, ?, ?)').run('Anna', now, now);
  const clip = store.sql.prepare("INSERT INTO clip_vectors (event_id, seg, attr, camera_id, ts, label, model, vec) VALUES (?, 0, 0, 'cam1', ?, 'person', 'clip', ?)");
  for (let i = 0; i < EVENTS; i++) clip.run(`e${i}`, from + i, new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer));
  store.sql.exec("INSERT INTO action_looks VALUES ('e1', 'm', 1), ('e2', 'm', 2)");
  store.sql.exec('COMMIT');
  store.sql.exec("UPDATE events SET favorite = 1 WHERE id = 'e7'");
  store.keepSegment(11);
  store.close();
  return dir;
}

const pagesOf = (file: string) => statSync(file).size / PAGE;

function overwrite(file: string, pages: number[], fill: number): void {
  const fd = openSync(file, 'r+');
  for (const page of pages) writeSync(fd, Buffer.alloc(PAGE, fill), 0, PAGE, (page - 1) * PAGE);
  closeSync(fd);
}

/** The pages the rows of a table lie on, leaves and what is too long for them. */
function pagesOfTable(file: string, table: string): number[] {
  const db = new DatabaseSync(file, { readOnly: true });
  const pages = db.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype != 'internal' ORDER BY pageno").all(table) as { pageno: number }[];
  db.close();
  return pages.map((page) => page.pageno);
}

function start(dir: string) {
  const hostEvents = new Map<string, () => void>();
  const lines: string[] = [];
  const notices: { title: string; body: string; adminOnly?: boolean }[] = [];
  const logger = {
    log: (message: string) => lines.push(`log: ${message}`),
    warn: (message: string) => lines.push(`warn: ${message}`),
    error: (message: string) => lines.push(`error: ${message}`),
    debug: noop,
    attention: noop,
    trace: noop,
  };
  const api = {
    storagePath: dir,
    on: (event: string, handler: () => void) => void hostEvents.set(event, handler),
    once: noop,
    emit: noop,
    notificationManager: { publish: async (notice: (typeof notices)[number]) => void notices.push(notice) },
    coreManager: { assistantAccess: async () => ({ allowed: false, language: 'en' }), getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
  };
  const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
  const nvr = new VionNvr(logger as never, api as never, storage as never);
  const internals = nvr as unknown as {
    store: Store;
    semantic: SemanticIndex;
    instanceId: string;
    salvages: Salvage[];
    orphans: unknown[];
    stop(): Promise<void>;
    salvageDamaged(): Promise<void>;
    sweepOrphans(): Promise<void>;
    onStoreError(error: unknown): void;
    endProcess: () => void;
  };
  return { nvr, internals, lines, notices, launched: () => hostEvents.get(API_EVENT.FINISH_LAUNCHING)!() };
}

const count = (store: Store, table: string) => Number((store.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

// ------------------------------------------------------------------ pages in the middle are gone: found when the recorder opens it
{
  const dir = recorded();
  const file = join(dir, 'nvr.db');
  const segmentPages = pagesOfTable(file, 'segments');
  const eventPages = pagesOfTable(file, 'events');
  const active = pagesOfTable(file, 'events_active');
  // three places among the files, one of them two pages long, the last page of the table too; some of the events;
  // and the index the start reads, so that the damage shows there
  overwrite(file, [segmentPages[10], segmentPages[40], segmentPages[41], segmentPages.at(-1)!], 0);
  overwrite(file, [eventPages[5], eventPages[60]], 0x5a);
  overwrite(file, active, 0);
  const { size } = statSync(file);

  const { internals, lines, notices } = start(dir);
  assert.ok(lines.some((line) => /^error: The database of the archive is damaged \(.+\): put aside as .+ the recording goes on in a new one$/.test(line)), lines.join('\n'));
  assert.equal(internals.instanceId, 'this-recorder', 'it is the same recorder');
  assert.equal(count(internals.store, 'faces'), 1, 'the known faces are there from the first moment');
  const [aside] = uncopied(dir);
  assert.ok(statSync(aside).size >= size, 'the damaged file is kept, whole');
  // the recording goes on at once, its numbers apart from those still to come
  const id = internals.store.addSegment(row(SEGMENTS + 10));
  assert.ok(id > SEGMENTS * 1000 && Number.isSafeInteger(id), `a new file has a number of its own: ${id}`);

  // a file of before has no row yet: it is not taken for one without a row
  mkdirSync(join(dir, 'recordings', 'cam1', '2026-12-27'), { recursive: true });
  const path = join(dir, 'recordings', row(100).path);
  writeFileSync(path, 'video');
  utimesSync(path, new Date(now - 7_200_000), new Date(now - 7_200_000));
  await internals.sweepOrphans();
  assert.deepEqual(internals.orphans, []);
  assert.ok(existsSync(path));

  await internals.salvageDamaged();
  const segments = count(internals.store, 'segments');
  const events = count(internals.store, 'events');
  console.log(`damaged pages: ${segments - 1} of ${SEGMENTS} files, ${events} of ${EVENTS} events are back`);
  assert.ok(segments - 1 > SEGMENTS * 0.95 && segments - 1 < SEGMENTS, `the files but those of the damaged pages: ${segments}`);
  assert.ok(events > EVENTS * 0.97 && events < EVENTS, `the events but those of the damaged pages: ${events}`);
  assert.deepEqual({ ...internals.store.segment(3000)!, path: '' }, { ...internals.store.segment(3000)!, ...row(2999), id: 3000, path: '' }, 'a file keeps its number and all it says');
  assert.equal(internals.store.event('e7')?.favorite, 1);
  assert.deepEqual(internals.store.keptSegments().map((segment) => segment.id), [11]);
  assert.equal(count(internals.store, 'clip_vectors'), EVENTS);
  assert.equal(count(internals.store, 'action_looks'), 2);
  assert.equal(internals.store.sql.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  for (const event of internals.store.sql.prepare('SELECT data FROM events').all()) JSON.parse(String(event.data));
  // the search reads the vectors that came after the start
  await internals.semantic.warm();
  assert.equal((internals.semantic as unknown as { indexes: Map<string, { count: number }> }).indexes.get('clip')?.count, EVENTS);
  assert.deepEqual(notices.map((notice) => notice.title), ['The archive database is damaged', 'The archive database is restored']);
  assert.ok(notices.every((notice) => notice.adminOnly), 'the admins alone are told');
  assert.match(notices[1].body, new RegExp(`${events} events, ${segments - 1} recorded files`));
  assert.deepEqual(uncopied(dir), [], 'copied once');
  assert.ok(existsSync(aside), 'and kept');
  await internals.stop();

  // the next start finds nothing to do
  const again = start(dir);
  assert.equal(again.internals.salvages.length, 0);
  assert.equal(count(again.internals.store, 'segments'), segments);
  assert.ok(!again.lines.some((line) => /damaged/.test(line)), again.lines.join('\n'));
  await again.internals.stop();
}

// ------------------------------------------------------------------ the first page is gone: nothing can be read, the recording goes on
{
  const dir = recorded();
  overwrite(join(dir, 'nvr.db'), [1], 0x5a);
  const { internals, notices } = start(dir);
  internals.store.addSegment(row(1));
  await internals.salvageDamaged();
  assert.equal(count(internals.store, 'segments'), 1);
  assert.match(notices.at(-1)!.body, /Nothing could be read/);
  assert.deepEqual(uncopied(dir), []);
  await internals.stop();
}

// ------------------------------------------------------------------ the copy is cut off by a stop: the next start goes on from there
{
  const dir = recorded();
  const file = putAside(dir, 'spec');
  const store = new Store(join(dir, 'nvr.db'), join(dir, 'recordings'));
  new SemanticIndex(store.sql);
  new PersonIndex(store.sql);
  new FaceStore(store.sql, join(dir, 'faces'));
  let batches = 0;
  const first = new Salvage(file, store);
  first.settings();
  first.first();
  assert.equal(await first.rest(() => ++batches === 12), undefined, 'stopped');
  first.close();
  const before = count(store, 'segments');
  assert.ok(before > 0 && before < SEGMENTS, `in the middle of the files: ${before}`);
  // what the retention deleted meanwhile does not come back
  store.deleteSegment(1);
  store.close();
  const { internals } = start(dir);
  await internals.salvageDamaged();
  assert.equal(count(internals.store, 'segments'), SEGMENTS - 1);
  assert.equal(count(internals.store, 'events'), EVENTS);
  await internals.stop();
}

// ------------------------------------------------------------------ the damage shows while it runs: put aside, and the process ends for a new start
{
  const dir = recorded();
  const { internals, lines } = start(dir);
  const ended = new Promise<void>((resolve) => (internals.endProcess = resolve));
  internals.onStoreError(Object.assign(new Error('database or disk is full'), { errcode: 13 }));
  internals.onStoreError(new Error('something else'));
  assert.equal(uncopied(dir).length, 0, 'a full disk or another failure is no damage');
  internals.onStoreError(Object.assign(new Error('database disk image is malformed'), { errcode: 11 }));
  internals.onStoreError(Object.assign(new Error('database disk image is malformed'), { errcode: 11 }));
  await ended;
  assert.equal(uncopied(dir).length, 1);
  assert.equal(lines.filter((line) => /damaged/.test(line)).length, 1, lines.join('\n'));
  const next = start(dir);
  await next.internals.salvageDamaged();
  assert.equal(count(next.internals.store, 'segments'), SEGMENTS);
  await next.internals.stop();
}

// ------------------------------------------------------------------ what counts as damage, and how many files are kept
{
  assert.equal(damageOf(Object.assign(new Error(), { errcode: 779 })), 'damaged', 'SQLITE_CORRUPT_INDEX');
  assert.equal(damageOf(Object.assign(new Error(), { errcode: 5 })), undefined, 'busy');
  const watch = new DamageWatch();
  const unread = Object.assign(new Error('disk I/O error'), { errcode: 266 });
  assert.deepEqual([0, 1, 2, 3].map((i) => watch.says(unread, i * 1000)), [false, false, false, false]);
  assert.equal(watch.says(unread, 400_000), false, 'the ones of before are too long ago');
  for (let i = 1; i < 4; i++) watch.says(unread, 400_000 + i);
  assert.equal(watch.says(unread, 400_010), true, 'a disk that goes on not giving its pages');

  const dir = mkdtempSync(join(tmpdir(), 'nvr-damaged-'));
  for (let i = 1; i <= 4; i++) {
    writeFileSync(join(dir, 'nvr.db'), 'x');
    const file = putAside(dir, 'spec', i);
    if (i !== 1) writeFileSync(`${file}.json`, JSON.stringify({ doneAt: i }));
  }
  assert.equal(dropOld(dir), 1);
  assert.deepEqual(readdirSync(join(dir, 'damaged-db')).filter((name) => name.endsWith('.db')), ['nvr-1.db', 'nvr-3.db', 'nvr-4.db'], 'the newest two, and one whose rows are not copied yet');
}

console.log('damaged-db.spec: damaged pages, a damaged first page, a copy cut off, damage while it runs, what counts as damage — ok');
process.exit(0);
