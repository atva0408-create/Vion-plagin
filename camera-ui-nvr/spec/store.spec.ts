// The index database alone (src/store.ts): a page of events never ends between events that started in the same
// millisecond (the client asks for the next page with `before` = the start of the last one), the oldest-segment
// lookup of the quota guard reads an index, also in a database made before that index existed, and episodes are
// counted by range, favorites and cameras.
// Run: npx tsx spec/store.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ArchiveSample } from '../src/retention-estimate.js';
import { Store } from '../src/store.js';

import type { RecordedEvent } from '../src/types.js';

const dir = mkdtempSync(join(tmpdir(), 'nvr-store-'));

// ------------------------------------------------------------------ event pages

{
  const store = new Store(join(dir, 'events.db'));
  const event = (id: string, startTime: number, cameraId = 'cam1') =>
    ({ id, cameraId, state: 'ended', startTime, endTime: startTime + 1000, lastUpdate: startTime + 1000, types: [], triggers: [], segments: [] }) as unknown as RecordedEvent;
  // three cameras fire in the same millisecond (one detection pass), twice
  const all = [
    event('a', 1000),
    event('b', 2000),
    event('c1', 3000),
    event('c2', 3000, 'cam2'),
    event('c3', 3000, 'cam3'),
    event('d', 4000),
    event('e1', 5000),
    event('e2', 5000, 'cam2'),
    event('e3', 5000, 'cam3'),
    event('f', 6000),
  ];
  for (const e of all) store.upsertEvent(e);
  store.setFavorite('c2', true);

  /** Reads everything the way the UI and the re-index do: the next page starts before the last row of this one. */
  const walk = (limit: number, filter: { cameraIds?: string[]; favoritesOnly?: boolean } = {}) => {
    const ids: string[] = [];
    let before: number | undefined;
    for (let page = 0; page < 100; page++) {
      const rows = store.events({ ...filter, before, limit });
      ids.push(...rows.map((r) => r.id));
      if (rows.length < limit) break;
      before = rows[rows.length - 1].start_ms;
    }
    return ids;
  };
  for (let limit = 1; limit <= all.length + 1; limit++) {
    const ids = walk(limit);
    assert.deepEqual([...ids].sort(), all.map((e) => e.id).sort(), `pages of ${limit}: every event is listed once`);
    assert.deepEqual(
      ids.map((id) => all.find((e) => e.id === id)!.startTime),
      all.map((e) => e.startTime).sort((x, y) => y - x),
      `pages of ${limit}: newest first`,
    );
  }
  // the events taken past the limit are the ones the query asked for, not their neighbours in time
  assert.deepEqual(walk(1, { cameraIds: ['cam1'] }), ['f', 'e1', 'd', 'c1', 'b', 'a']);
  assert.deepEqual(walk(1, { cameraIds: ['cam2', 'cam3'] }).sort(), ['c2', 'c3', 'e2', 'e3']);
  assert.deepEqual(walk(1, { favoritesOnly: true }), ['c2']);
  // a page that is not full is left as it is
  assert.equal(store.events({ limit: 50 }).length, all.length);
  assert.equal(store.events({ limit: 0 }).length, 0);
  store.upsertEvent({ ...event('long', 500), endTime: 7000 });
  store.upsertEvent({ ...event('live', 300, 'cam2'), state: 'active', endTime: undefined });
  store.upsertEvent({ ...event('other', 100, 'other'), state: 'active', endTime: undefined });
  const range = { startMs: 6000, endMs: 6000, limit: 20 };
  const scoped = { ...range, cameraIds: ['cam1', 'cam2'] };
  assert.deepEqual(store.events(range).map((r) => r.id).sort(), ['e1', 'e2', 'e3', 'f', 'live', 'long', 'other']);
  assert.deepEqual(store.events(scoped).map((r) => r.id).sort(), ['e1', 'e2', 'f', 'live', 'long']);
  assert.deepEqual(store.eventDigests({ ...scoped, before: 6000, limit: 1 }).map((r) => r.id).sort(), ['e1', 'e2']);
  assert.deepEqual(store.events({ ...scoped, state: 'active' }).map((r) => r.id), ['live']);
  assert.deepEqual(store.events({ ...scoped, startMs: 4000, favoritesOnly: true }).map((r) => r.id), ['c2']);
  const recent = planOf(store, () => store.events(scoped), [1, 2, 6000, 1, 2, 6000, 6000, 20]);
  assert.match(recent, /events_camera_end.*<expr>>/);
  assert.match(recent, /INTEGER PRIMARY KEY/);
  assert.match(recent, /events_active/);
  store.sql.exec('BEGIN');
  for (let i = 0; i < 2050; i++) store.upsertEvent(event('new-' + i, 10_000 + i));
  store.sql.exec('COMMIT');
  assert.equal(store.largeArchive(), true);
  assert.deepEqual(store.events(scoped).map((r) => r.id).sort(), ['e1', 'e2', 'f', 'live', 'long'], 'the wide range fallback is equivalent');
  store.close();
}

// ------------------------------------------------------------------ the oldest segment

const segment = (camera: string, startUs: number, bytes = 1000) => ({
  camera_id: camera,
  role: 'high',
  start_us: startUs,
  end_us: startUs + 60_000_000,
  path: join(dir, `${camera}-${startUs}.ts`),
  bytes,
  codec: 'h264' as const,
  codec_string: 'avc1.640028',
  width: 1920,
  height: 1080,
  video_pid: 256,
  audio_pid: -1,
  keyframes: '[]',
});

/** The plan SQLite makes for the statement `run` sends to the database. */
function planOf(store: Store, run: () => unknown, values: number[] = [1]): string {
  const db = store.sql;
  const prepare = db.prepare.bind(db);
  let sql = '';
  db.prepare = (text: string) => prepare((sql = text));
  try {
    run();
  } finally {
    db.prepare = prepare;
  }
  return (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]).map((row) => row.detail).join(' | ');
}

{
  const store = new Store(join(dir, 'next.db'));
  const later = store.addSegment(segment('a', 2000));
  const first = store.addSegment(segment('a', 1000));
  const second = store.addSegment({ ...segment('a', 1000), path: join(dir, 'same-time.ts') });
  store.addSegment(segment('a', 500));
  assert.equal(store.nextSegment('a', 'high', first, 1000)?.id, second);
  assert.equal(store.nextSegment('a', 'high', second, 1000)?.id, later);
  assert.equal(store.nextSegment('a', 'high', later, 2000), undefined);
  assert.match(planOf(store, () => store.nextSegment('a', 'high', first, 1000)), /start_us>/);
  store.close();
}

{
  // The range, a seek and the playback cursor must agree even if SQLite reads equal starts in end-time order.
  const store = new Store(':memory:');
  const first = store.addSegment({ ...segment('a', 1000), end_us: 4000 });
  const second = store.addSegment({ ...segment('a', 1000), end_us: 2000 });
  const third = store.addSegment({ ...segment('a', 1000), end_us: 3000 });
  const later = store.addSegment(segment('a', 6000));
  store.sql.exec('DROP INDEX segments_camera_time');
  assert.deepEqual(store.segments('a', 'high', 1500, 5000).map((s) => s.id), [first, second, third]);
  assert.equal(store.segmentAt('a', 'high', 1500)?.id, first);
  assert.equal(store.nextSegment('a', 'high', first, 1000)?.id, second);
  assert.equal(store.nextSegment('a', 'high', second, 1000)?.id, third);
  assert.equal(store.segmentAt('a', 'high', 4000)?.id, first);
  assert.equal(store.segmentAt('a', 'high', 4001)?.id, later);
  store.close();
}

{
  const store = new Store(':memory:');
  const plan = planOf(store, () => store.segmentAt('a', 'high', 1000), [1, 2, 3]);
  assert.match(plan, /segments_camera_span .*start_us>/, plan);
  const range = planOf(store, () => store.segments('a', 'high', 1000, 2000), [1, 2, 3, 4]);
  assert.match(range, /start_us>\? AND start_us<\?/, range);
  const gap = planOf(store, () => store.hasSegments('a', 'high', 1000, 2000), [1, 2, 3, 4]);
  assert.match(gap, /COVERING INDEX segments_camera_span .*start_us>\? AND start_us<\?/, gap);
  store.close();
}

{
  const store = new Store(join(dir, 'segments.db'));
  for (let i = 0; i < 50; i++) store.addSegment(segment(`cam${i % 5}`, (50 - i) * 60_000_000));
  assert.equal(store.oldestSegments(1)[0].start_us, 60_000_000, 'the oldest file of all cameras');
  const plan = planOf(store, () => store.oldestSegments(1));
  assert.match(plan, /USING INDEX segments_time/, `the oldest segment is read from an index, not found by sorting every row: ${plan}`);
  assert.doesNotMatch(plan, /TEMP B-TREE/, plan);
  // the retention's segments past the days kept: those that ended before the cutoff, not one going over it; read from the
  // old end of the index — a scan of every row stopped the recorder ~50 s at each start on a cold disk (the bench's HDD)
  const cutoffUs = 20 * 60_000_000;
  assert.deepEqual(
    store.segmentsBefore(cutoffUs, 200).map((row) => row.start_us),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map((m) => m * 60_000_000),
    'ended before the cutoff, oldest first; the one from 19 to 20 min ends at it and stays',
  );
  assert.deepEqual(store.segmentsBefore(cutoffUs, 3).length, 3);
  const before = planOf(store, () => store.segmentsBefore(cutoffUs, 200));
  assert.match(before, /SEARCH segments USING INDEX segments_time \(start_us<\?\)/, `only the old rows are read: ${before}`);
  // «has a recording» for a range in a pause of the recording looks at every earlier file of the camera: from the index
  // alone, not from the rows with their keyframes (a cold HDD held the recorder a minute at a start, 2026-10-16)
  const db = (store as unknown as { db: DatabaseSync }).db;
  const reaching = (db.prepare(`EXPLAIN QUERY PLAN ${store.anySegmentSql}`).all('cam1', 'high', 1, 2) as { detail: string }[]).map((r) => r.detail).join(' | ');
  assert.match(reaching, /USING COVERING INDEX segments_camera_span/, reaching);
  store.close();
}
{
  // a database from a version without the index gets it when it is opened
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE segments (id INTEGER PRIMARY KEY AUTOINCREMENT, camera_id TEXT NOT NULL, role TEXT NOT NULL, start_us INTEGER NOT NULL,
    end_us INTEGER NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL, codec TEXT NOT NULL, codec_string TEXT NOT NULL, width INTEGER NOT NULL,
    height INTEGER NOT NULL, video_pid INTEGER NOT NULL, audio_pid INTEGER NOT NULL DEFAULT -1, keyframes TEXT NOT NULL);
    CREATE INDEX segments_camera_time ON segments (camera_id, role, start_us);
    INSERT INTO segments (camera_id, role, start_us, end_us, path, bytes, codec, codec_string, width, height, video_pid, keyframes)
    VALUES ('c', 'high', 5, 6, '/b.ts', 1, 'h264', 'avc1.640028', 1920, 1080, 256, '[]'), ('c', 'high', 1, 2, '/a.ts', 1, 'h264', 'avc1.640028', 1920, 1080, 256, '[]');`);
  const before = (old.prepare('EXPLAIN QUERY PLAN SELECT * FROM segments ORDER BY start_us LIMIT ?').all(1) as { detail: string }[]).map((r) => r.detail).join(' | ');
  assert.match(before, /TEMP B-TREE/, `the old database sorts every row for this (the check itself can tell): ${before}`);
  old.close();
  const store = new Store(path);
  assert.match(
    planOf(store, () => store.oldestSegments(1)),
    /USING INDEX segments_time/,
  );
  assert.equal(store.oldestSegments(1)[0].path, '/a.ts');
  const reaching = ((store as unknown as { db: DatabaseSync }).db.prepare(`EXPLAIN QUERY PLAN ${store.anySegmentSql}`).all('c', 'high', 1, 2) as { detail: string }[])
    .map((r) => r.detail)
    .join(' | ');
  assert.match(reaching, /USING COVERING INDEX segments_camera_span/, reaching);
  assert.equal(store.hasSegments('c', 'high', 3, 4), false);
  assert.equal(store.hasSegments('c', 'high', 2, 4), true);
  // and the index its archive is summed from
  assert.match(
    planOf(store, () => store.totalBytes(), []),
    /USING COVERING INDEX segments_camera_sum/,
  );
  assert.equal(store.totalBytes(), 2);
  store.close();
  new Store(path).close(); // opening again must not fail on the index that now exists
}
{
  const path = join(dir, 'long.db');
  const minute = 60_000_000;
  const old = new Store(path);
  old.sql.exec('DROP TRIGGER long_segments_insert; DROP TRIGGER long_segments_update; DROP TRIGGER long_segments_delete; DROP TABLE long_segments');
  const long = old.addSegment({ ...segment('c', 0), end_us: 10 * minute });
  old.addSegment(segment('c', 4 * minute));
  const next = old.addSegment(segment('c', 15 * minute));
  old.close();

  const store = new Store(path);
  const at = (time: number, found: boolean) => {
    assert.equal(store.hasSegments('c', 'high', time, time), found);
    assert.equal(store.segmentAt('c', 'high', time)?.id, found ? long : next);
    assert.deepEqual(store.segments('c', 'high', time, time).map((s) => s.id), found ? [long] : []);
    assert.equal(store.hasSegments('c', 'low', time, time), false);
    assert.equal(store.hasSegments('d', 'high', time, time), false);
  };
  at(10 * minute, true); // backfilled when opening the old archive, reaches past the shorter file
  at(10 * minute + 1, false);
  assert.ok(store.endSegmentAt(long, 2 * minute, 10 * minute));
  at(2 * minute, true);
  at(10 * minute, false);
  assert.equal(store.sql.prepare('SELECT 1 FROM long_segments').get(), undefined);
  store.updateSegment(long, 12 * minute, 100, '[]');
  at(12 * minute, true);
  store.sql.exec('BEGIN');
  store.deleteSegment(long);
  at(12 * minute, false);
  store.sql.exec('ROLLBACK');
  at(12 * minute, true);
  store.deleteSegment(long);
  assert.equal(store.sql.prepare('SELECT 1 FROM long_segments').get(), undefined);
  const fresh = store.addSegment({ ...segment('c', 0), end_us: 8 * minute });
  assert.equal(store.segmentAt('c', 'high', 8 * minute)?.id, fresh);
  store.close();
  const reopened = new Store(path);
  assert.equal(reopened.segmentAt('c', 'high', 8 * minute)?.id, fresh);
  reopened.close();
}
{
  // The size of the archive is summed by the retention guard and for the storage page: from an index
  // alone. Read from the rows (each with its keyframes: 2400 pages for the bench's 11 600 files, 2026-11-14) the first
  // pass after a start on a cold hard disk held the recorder for as long as that read took, and the video of every
  // camera goes through its thread.
  const store = new Store(join(dir, 'sums.db'));
  const ids: number[] = [];
  for (let i = 0; i < 40; i++) ids.push(store.addSegment(segment(`cam${i % 4}`, (i + 1) * 60_000_000, 1000 + i)));
  assert.equal(store.totalBytes(), 40 * 1000 + (39 * 40) / 2);
  const total = planOf(store, () => store.totalBytes(), []);
  assert.match(total, /SCAN segments USING COVERING INDEX segments_camera_sum/, total);
  const cam1 = () => ({ ...store.cameraStats().find((row) => row.camera_id === 'cam1') });
  assert.deepEqual(cam1(), { camera_id: 'cam1', bytes: 10_190, count: 10, oldest: 2 * 60_000_000, newest: 39 * 60_000_000 });
  const cameras = planOf(store, () => store.cameraStats(), []);
  assert.match(cameras, /SCAN segments USING COVERING INDEX segments_camera_sum/, cameras);
  // a file is in its row while it is written, and the row follows it: summed as it is now, and not once it is deleted
  store.updateSegment(ids[1], 3 * 60_000_000 + 5, 5001, '[]');
  store.deleteSegment(ids[37]);
  assert.deepEqual(cam1(), { camera_id: 'cam1', bytes: 10_190 - 1001 + 5001 - 1037, count: 9, oldest: 2 * 60_000_000, newest: 35 * 60_000_000 });
  assert.equal(store.totalBytes(), 40 * 1000 + (39 * 40) / 2 - 1001 + 5001 - 1037);
  store.close();
}

{
  const store = new Store(join(dir, 'cold.db'));
  assert.equal(store.largeArchive(), false);
  assert.equal(store.oldestVideo().size, 0);
  store.sql.exec('BEGIN');
  for (let i = 0; i < 1200; i++) store.addSegment(segment('cam' + (i % 3), 1001 * i, i + 123));
  store.sql.exec('COMMIT');
  assert.deepEqual([...store.oldestVideo()], [['cam0', 0], ['cam1', 1], ['cam2', 2]]);
  assert.equal(store.largeArchive(), true);
  const snapshot = store.cameraStats().map((row) => ({ ...row }));
  const before = store.totalBytes();
  let inserted = false;
  setImmediate(() => {
    store.addSegment(segment('new', 3000, 901));
    inserted = true;
  });
  const sample = new ArchiveSample(86_400_000_000 + 1001 * 200);
  assert.deepEqual(await store.storageSizes(sample), snapshot, 'a concurrent write cannot change an active measurement');
  assert.equal(sample.days, 1, 'the shared WAL snapshot includes the earliest day');
  assert.equal(inserted, true, 'the recorder can write before a large scan finishes');
  assert.equal(await store.retentionBytes(), before + 901, 'a new pass includes the write');
  store.close();
}

// ------------------------------------------------------------------ episodes

{
  const store = new Store(join(dir, 'episodes.db'));
  const episode = (id: string, startMs: number, endMs: number, cameras: string[], favorite = false) =>
    store.upsertEpisode(
      { id, start_ms: startMs, end_ms: endMs, favorite: favorite ? 1 : 0, data: JSON.stringify({ episode: { id, members: cameras.map((cameraId) => ({ cameraId })) } }) },
      [],
    );
  episode('morning', 1000, 2000, ['gate', 'door']);
  episode('noon', 5000, 6000, ['door', 'lift'], true);
  episode('evening', 9000, 9500, ['gate', 'yard']);
  const ALL = { fromMs: 0, toMs: Number.MAX_SAFE_INTEGER };
  assert.equal(store.episodeCount(ALL), 3);
  assert.equal(store.episodeCount({ ...ALL, favoritesOnly: true }), 1);
  assert.equal(store.episodeCount({ ...ALL, cameraIds: ['gate'] }), 2, 'episodes with an event of the camera');
  assert.equal(store.episodeCount({ ...ALL, cameraIds: ['gate', 'door'] }), 3, 'an episode of two chosen cameras counts once');
  assert.equal(store.episodeCount({ ...ALL, cameraIds: ['garage'] }), 0);
  assert.equal(store.episodeCount({ ...ALL, cameraIds: ['lift'], favoritesOnly: true }), 1);
  assert.equal(store.episodeCount({ fromMs: 2000, toMs: 5000 }), 2, 'an episode counts while it overlaps the range');
  assert.equal(store.episodeCount({ fromMs: 2001, toMs: 4999 }), 0);
  assert.equal(store.episodeCount({ fromMs: 6001, toMs: Number.MAX_SAFE_INTEGER, cameraIds: ['gate'] }), 1);
  // the list and the count agree on what a range holds
  assert.equal(store.episodeCount({ fromMs: 2000, toMs: 5000 }), store.episodes({ fromMs: 2000, toMs: 5000, limit: 100 }).length);
  // the episodes still open are read while the recorder is made, and the server waits for that with its cameras: the
  // latest ones by an index, not every episode there ever was
  assert.deepEqual(
    store.episodesEndingAfter(6000).map((row) => row.id),
    ['noon', 'evening'],
  );
  // in the order of their starts, as the candidates are restored: one that began before the others and ends after
  // them comes first (by their ends alone it came last)
  episode('long', 4000, 9900, ['yard']);
  assert.deepEqual(
    store.episodesEndingAfter(6000).map((row) => row.id),
    ['long', 'noon', 'evening'],
  );
  store.deleteEpisode('long');
  const open = planOf(store, () => store.episodesEndingAfter(6000));
  assert.match(open, /SEARCH episodes USING INDEX episodes_end \(end_ms>\?\)/, open);
  store.close();
}

// ------------------------------------------------------------------ «нет» is no type of an event (VION 2.6.1)

{
  // events recorded before kept a question answered only «нет» among their types: taken out, a batch at a time
  const store = new Store(join(dir, 'answers.db'));
  const said = (...labels: string[]) => labels.map((label) => ({ type: label.slice(0, label.indexOf(': ')), label, confidence: 0.9 }));
  const event = (id: string, types: string[], attributes: unknown[]) =>
    ({ id, cameraId: 'kids', state: 'ended', startTime: 1000, endTime: 2000, lastUpdate: 2000, types, triggers: [], segments: [{ firstSeen: 1, lastSeen: 2, detections: [{ label: 'person', score: 0.9 }], attributes }] }) as unknown as RecordedEvent;
  store.upsertEvent(event('only-no', ['motion', 'person', 'играет в компьютер'], said('играет в компьютер: нет', 'играет в компьютер: нет')));
  store.upsertEvent(event('no-then-yes', ['motion', 'person', 'играет в компьютер'], said('играет в компьютер: нет', 'играет в компьютер: да')), true);
  store.upsertEvent(event('posture', ['motion', 'person', 'поза'], said('поза: сидит')));
  store.upsertEvent(event('no-and-posture', ['motion', 'person', 'падение', 'поза'], said('падение: нет', 'поза: лежит')));
  // a class of a module named like a question is a class: its detection keeps it
  store.upsertEvent({ ...event('class', ['motion', 'самокат'], said('самокат: нет')), segments: [{ firstSeen: 1, lastSeen: 2, detections: [{ label: 'самокат', score: 0.9 }], attributes: said('самокат: нет') }] } as unknown as RecordedEvent);
  for (let i = 0; i < 7; i++) store.upsertEvent(event(`bulk-${i}`, ['motion', 'person', 'бег'], said('бег: нет')));
  const types = (id: string) => (JSON.parse(store.event(id)!.data) as RecordedEvent).types;
  let after: number | undefined = 0;
  let batches = 0;
  let changed = 0;
  while (after !== undefined) {
    const step = store.dropNoAnswerTypes(after, 3);
    changed += step.changed;
    after = step.next;
    batches++;
  }
  assert.ok(batches >= 4, `${batches} batches of 3`);
  assert.equal(changed, 9);
  assert.deepEqual(types('only-no'), ['motion', 'person']);
  assert.deepEqual(types('no-then-yes'), ['motion', 'person', 'играет в компьютер']);
  assert.deepEqual(types('posture'), ['motion', 'person', 'поза']);
  assert.deepEqual(types('no-and-posture'), ['motion', 'person', 'поза']);
  assert.deepEqual(types('class'), ['motion', 'самокат']);
  assert.deepEqual(types('bulk-6'), ['motion', 'person']);
  // the rest of the event and its favorite stay as they were
  assert.equal(store.event('no-then-yes')!.favorite, 1);
  assert.deepEqual((JSON.parse(store.event('only-no')!.data) as RecordedEvent).segments[0].attributes, said('играет в компьютер: нет', 'играет в компьютер: нет'));
  // again: nothing left to change
  assert.deepEqual(store.dropNoAnswerTypes(0, 100), { changed: 0, next: undefined });
  store.close();
}

console.log('store.spec: event pages over equal start times, index for the oldest segment (new and old database), episode count, «нет» out of old types — ok');
process.exit(0);
