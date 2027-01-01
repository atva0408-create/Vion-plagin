import { existsSync } from 'node:fs';
import { join, posix, relative, sep, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ArchiveSample } from './retention-estimate.js';
import { inPortions } from './portions.js';

import type { StatementSync } from 'node:sqlite';
import type { VideoCodec } from './media/ts-demux.js';
import type { MeasuredStream } from './quality.js';
import type { RecordedEvent, StoredCrossing } from './types.js';

/**
 * An event still going on reaches now: one running since before a range was missing from it ("today" did not show the
 * child at the computer since 23:30), the range is about when the event was, not when it began. Events lost by the
 * server are ended within 10 minutes (closeStaleActive), so this does not keep a dead one in every range.
 */
const stillOn = (table = '') => `(${table}end_ms IS NULL AND ${table}state = 'active')`;

// Most files last one minute. Keep the exceptions in a small covering index, including repaired files and
// recordings made with a different segment length. A seek can then skip the entire history before this bound.
const SHORT_SPAN_US = 120_000_000;
// The files kept for a favourite are out of what goes by age and for room (kept_segments).
const NOT_KEPT = 'segments.id NOT IN (SELECT id FROM kept_segments)';
// The first three parameters of a stream query are camera, role and the timestamp in microseconds.
const streamFrom = `camera_id = ? AND role = ? AND end_us >= ? AND start_us >= ?3 - COALESCE(
  (SELECT MAX(span_us) FROM long_segments WHERE camera_id = ?1 AND role = ?2), ${SHORT_SPAN_US})`;

export interface SegmentRow {
  id: number;
  camera_id: string;
  role: string;
  start_us: number;
  end_us: number;
  /**
   * As stored, not a place to open: `<camera>/<day>/<file>` below the recordings directory, or, in rows of older
   * versions, the absolute path the file was written at. `Store.file()` says where the file is now.
   */
  path: string;
  bytes: number;
  codec: VideoCodec;
  codec_string: string;
  width: number;
  height: number;
  video_pid: number;
  /** PID of the recorded AAC stream, -1 for a segment without sound (also every segment recorded before sound existed). */
  audio_pid: number;
  /** JSON array of [byteOffset, tsUs] for every keyframe. */
  keyframes: string;
}

export interface Keyframe {
  offset: number;
  tsUs: number;
}

export interface EventRow {
  id: string;
  camera_id: string;
  start_ms: number;
  end_ms: number | null;
  state: string;
  data: string;
  favorite: number;
}

/** What the event statistics need of an event, read from its stored JSON by the database (`Store.eventDigests`). */
export interface EventDigest {
  id: string;
  camera_id: string;
  start_ms: number;
  end_ms: number | null;
  /** JSON of the event's `types`. */
  types: string | null;
  /** How many segments it has. */
  segments: number | null;
}

export interface EpisodeRow {
  id: string;
  start_ms: number;
  end_ms: number;
  favorite: number;
  /** JSON of the stored episode (episodes.ts `StoredEpisode`). */
  data: string;
}

interface CameraStats {
  camera_id: string;
  bytes: number;
  count: number;
  oldest: number;
  newest: number;
}

export class Store {
  private readonly db: DatabaseSync;
  private anySegment: StatementSync | undefined;
  private seekSegment: StatementSync | undefined;
  private rangeSegments: StatementSync | undefined;

  /**
   * `recordingsDir`: the directory the segment files are kept in. With it new rows name their file below it and
   * `file()` finds a file wherever the archive is now; without it (a store on its own) a path is kept and given as it is.
   */
  constructor(
    private readonly path: string,
    private readonly recordingsDir?: string,
  ) {
    this.db = new DatabaseSync(path);
    try {
      this.prepareTables();
    } catch (error) {
      // a damaged file is put aside by who opened it (recovery.ts): not held open here
      this.db.close();
      throw error;
    }
  }

  private prepareTables(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        camera_id TEXT NOT NULL,
        role TEXT NOT NULL,
        start_us INTEGER NOT NULL,
        end_us INTEGER NOT NULL,
        path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        codec TEXT NOT NULL,
        codec_string TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        video_pid INTEGER NOT NULL,
        keyframes TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS segments_camera_time ON segments (camera_id, role, start_us);
      -- A seek can check coverage without reading the full rows with their keyframes.
      CREATE INDEX IF NOT EXISTS segments_camera_span ON segments (camera_id, role, start_us, end_us);
      -- Only the first open reads the old spans, directly from the index without paths or keyframes.
      SAVEPOINT index_long_segments;
      CREATE TABLE IF NOT EXISTS long_segments AS
        SELECT id, camera_id, role, end_us - start_us AS span_us FROM segments INDEXED BY segments_camera_span
        WHERE end_us - start_us > ${SHORT_SPAN_US};
      CREATE UNIQUE INDEX IF NOT EXISTS long_segments_id ON long_segments (id);
      CREATE INDEX IF NOT EXISTS long_segments_span ON long_segments (camera_id, role, span_us);
      CREATE TRIGGER IF NOT EXISTS long_segments_insert AFTER INSERT ON segments
        WHEN NEW.end_us - NEW.start_us > ${SHORT_SPAN_US} BEGIN
        INSERT INTO long_segments VALUES (NEW.id, NEW.camera_id, NEW.role, NEW.end_us - NEW.start_us);
      END;
      CREATE TRIGGER IF NOT EXISTS long_segments_update AFTER UPDATE OF id, camera_id, role, start_us, end_us ON segments
        WHEN OLD.end_us - OLD.start_us > ${SHORT_SPAN_US} OR NEW.end_us - NEW.start_us > ${SHORT_SPAN_US} BEGIN
        DELETE FROM long_segments WHERE id = OLD.id;
        INSERT INTO long_segments SELECT NEW.id, NEW.camera_id, NEW.role, NEW.end_us - NEW.start_us
          WHERE NEW.end_us - NEW.start_us > ${SHORT_SPAN_US};
      END;
      CREATE TRIGGER IF NOT EXISTS long_segments_delete AFTER DELETE ON segments
        WHEN OLD.end_us - OLD.start_us > ${SHORT_SPAN_US} BEGIN
        DELETE FROM long_segments WHERE id = OLD.id;
      END;
      RELEASE index_long_segments;
      CREATE INDEX IF NOT EXISTS segments_time ON segments (start_us);
      -- the size of the archive and of each camera's part, from the index alone: the guard sums it when needed and
      -- the storage page asks for it. Summed from the rows, the first pass after a start read every one of them from a
      -- cold disk, and the recorder (the video goes through its thread) stood as long as that took
      CREATE INDEX IF NOT EXISTS segments_camera_sum ON segments (camera_id, start_us, end_us, bytes);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        camera_id TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER,
        state TEXT NOT NULL,
        data TEXT NOT NULL,
        favorite INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS events_time ON events (start_ms);
      CREATE INDEX IF NOT EXISTS events_camera_time ON events (camera_id, start_ms);
      -- the events of a camera by when they ended, for the traces cleared behind the oldest video (pruneTracesBefore)
      CREATE INDEX IF NOT EXISTS events_camera_end ON events (camera_id, COALESCE(end_ms, start_ms));
      -- the events still going on, looked for every minute (closeStaleActive): a few rows, not a read of every event
      CREATE INDEX IF NOT EXISTS events_active ON events (state) WHERE state = 'active';
      -- the ended events newest first with their ids, from the index alone: the search index looks for those without a
      -- vector every two minutes (SemanticIndex.unindexed), and the rows of the events are big
      CREATE INDEX IF NOT EXISTS events_state_time ON events (state, start_ms, id);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_trace (event_id TEXT NOT NULL, t_ms INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS event_trace_event ON event_trace (event_id, t_ms);
      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        favorite INTEGER NOT NULL DEFAULT 0,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS episodes_time ON episodes (start_ms);
      -- the episodes still open, read while the recorder is made (episodesEndingAfter): the few latest, not all of them
      CREATE INDEX IF NOT EXISTS episodes_end ON episodes (end_ms);
      CREATE TABLE IF NOT EXISTS episode_members (
        episode_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        PRIMARY KEY (episode_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS episode_members_event ON episode_members (event_id);
      -- Only relative identifiers, so a pending job survives a restart and an archive move.
      CREATE TABLE IF NOT EXISTS pending_cleanup (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        item_id TEXT NOT NULL,
        camera_id TEXT NOT NULL,
        UNIQUE (kind, item_id, camera_id)
      );
      CREATE TABLE IF NOT EXISTS crossings (
        camera_id TEXT NOT NULL,
        line TEXT NOT NULL,
        direction TEXT NOT NULL,
        way TEXT,
        label TEXT NOT NULL,
        track_id INTEGER NOT NULL,
        at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS crossings_time ON crossings (at_ms);
      CREATE INDEX IF NOT EXISTS crossings_camera_time ON crossings (camera_id, at_ms);
      -- files past their days that stay for a favourite: out of what is deleted for room, of the oldest recording and
      -- of the forecast. A row goes with its file, whoever deletes it
      CREATE TABLE IF NOT EXISTS kept_segments (id INTEGER PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS kept_segments_delete AFTER DELETE ON segments BEGIN
        DELETE FROM kept_segments WHERE id = OLD.id;
      END;
      -- the favourites, asked for at every retention pass: a few rows, not a read of every event
      CREATE INDEX IF NOT EXISTS events_favorite ON events (camera_id, start_ms, end_ms) WHERE favorite = 1;
      CREATE INDEX IF NOT EXISTS episodes_favorite ON episodes (id) WHERE favorite = 1;
    `);
    // databases created before recorded sound have no such column
    const columns = this.db.prepare('PRAGMA table_info(segments)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'audio_pid')) this.db.exec('ALTER TABLE segments ADD COLUMN audio_pid INTEGER NOT NULL DEFAULT -1');
  }

  public close(): void {
    this.db.close();
  }

  /** The database, shared with the semantic index and the face store. */
  public get sql(): DatabaseSync {
    return this.db;
  }

  /** A separate WAL reader lets the recorder write between batches of a long assistant query. */
  public archiveReader(): DatabaseSync {
    return new DatabaseSync(this.path, { readOnly: true });
  }

  /** Index only. Loading a week of keyframe lists here can stall recording for seconds on an HDD. */
  public archiveTimes(cameraId: string, role: string, from: number, to: number): { startTime: number; endTime: number }[] {
    const rows = this.db
      .prepare(`SELECT start_us,end_us FROM segments INDEXED BY segments_camera_span WHERE ${streamFrom} AND start_us < ? ORDER BY start_us`)
      .iterate(cameraId, role, from * 1000, to * 1000) as Iterable<{ start_us: number; end_us: number }>;
    const spans: { startTime: number; endTime: number }[] = [];
    for (const row of rows) {
      const startTime = Math.max(from, Math.round(row.start_us / 1000));
      const endTime = Math.min(to, Math.round(row.end_us / 1000));
      if (endTime <= startTime) continue;
      const last = spans.at(-1);
      if (last && last.endTime >= startTime) last.endTime = Math.max(last.endTime, endTime);
      else spans.push({ startTime, endTime });
    }
    return spans;
  }

  // --- crossings of the lines ---

  public addCrossings(rows: StoredCrossing[]): void {
    const insert = this.db.prepare('INSERT INTO crossings (camera_id, line, direction, way, label, track_id, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.db.exec('BEGIN');
    try {
      for (const row of rows) insert.run(row.cameraId, row.line, row.direction, row.way ?? null, row.label, row.trackId, row.at);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** The crossings of a range, newest first, a page at a time (`before`: the moment of the last one taken). */
  public crossingsPage(opts: { cameraIds?: string[]; startMs: number; endMs: number; before?: number; limit: number }): StoredCrossing[] {
    const where = ['at_ms >= ?', 'at_ms <= ?'];
    const args: (string | number)[] = [opts.startMs, opts.endMs];
    if (opts.before !== undefined) {
      where.push('at_ms < ?');
      args.push(opts.before);
    }
    if (opts.cameraIds?.length) {
      where.push(`camera_id IN (${opts.cameraIds.map(() => '?').join(',')})`);
      args.push(...opts.cameraIds);
    }
    const rows = this.db
      .prepare(`SELECT camera_id, line, direction, way, label, track_id, at_ms FROM crossings WHERE ${where.join(' AND ')} ORDER BY at_ms DESC LIMIT ?`)
      .all(...args, opts.limit) as { camera_id: string; line: string; direction: string; way: string | null; label: string; track_id: number; at_ms: number }[];
    return rows.map((row) => ({
      cameraId: row.camera_id,
      line: row.line,
      direction: row.direction === 'a-to-b' ? 'a-to-b' : 'b-to-a',
      ...(row.way === 'in' || row.way === 'out' ? { way: row.way } : {}),
      label: row.label,
      trackId: row.track_id,
      at: row.at_ms,
    }));
  }

  /** The labels the lines counted in a range, each once, in order. */
  public crossingLabels(opts: { cameraIds?: string[]; startMs: number; endMs: number }): string[] {
    const where = ['at_ms >= ?', 'at_ms <= ?'];
    const args: (string | number)[] = [opts.startMs, opts.endMs];
    if (opts.cameraIds?.length) {
      where.push(`camera_id IN (${opts.cameraIds.map(() => '?').join(',')})`);
      args.push(...opts.cameraIds);
    }
    const rows = this.db.prepare(`SELECT DISTINCT label FROM crossings WHERE ${where.join(' AND ')} ORDER BY label`).all(...args) as { label: string }[];
    return rows.map((row) => row.label);
  }

  /** The lines that counted in a range, by camera, and whether one of them was counted with a way in. */
  public crossingLines(opts: { cameraIds?: string[]; startMs: number; endMs: number }): { cameraId: string; line: string; hasWay: boolean }[] {
    const where = ['at_ms >= ?', 'at_ms <= ?'];
    const args: (string | number)[] = [opts.startMs, opts.endMs];
    if (opts.cameraIds?.length) {
      where.push(`camera_id IN (${opts.cameraIds.map(() => '?').join(',')})`);
      args.push(...opts.cameraIds);
    }
    const rows = this.db
      .prepare(`SELECT camera_id, line, MAX(way IS NOT NULL) AS has_way FROM crossings WHERE ${where.join(' AND ')} GROUP BY camera_id, line ORDER BY line`)
      .all(...args) as { camera_id: string; line: string; has_way: number }[];
    return rows.map((row) => ({ cameraId: row.camera_id, line: row.line, hasWay: row.has_way === 1 }));
  }

  /** How many crossed each line of a range, by camera, line, label and way: one query for the modules page. */
  public crossingTotals(opts: { startMs: number; endMs: number }): { cameraId: string; line: string; label: string; way?: 'in' | 'out'; count: number }[] {
    const rows = this.db
      .prepare('SELECT camera_id, line, label, way, COUNT(*) AS n FROM crossings WHERE at_ms >= ? AND at_ms <= ? GROUP BY camera_id, line, label, way')
      .all(opts.startMs, opts.endMs) as { camera_id: string; line: string; label: string; way: string | null; n: number }[];
    return rows.map((row) => ({
      cameraId: row.camera_id,
      line: row.line,
      label: row.label,
      ...(row.way === 'in' || row.way === 'out' ? { way: row.way } : {}),
      count: Number(row.n),
    }));
  }

  /** Counts are kept longer than the video (a year of a busy door is under a million short rows): older ones go. */
  public pruneCrossings(beforeMs: number): number {
    return Number(this.db.prepare('DELETE FROM crossings WHERE at_ms < ?').run(beforeMs).changes);
  }

  // --- meta ---
  public meta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  public setMeta(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
  }

  public dropMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  // --- segments ---
  /** The numbers of new files begin after `id`: below it are those of a database whose rows are still to come (recovery.ts). */
  public numberSegmentsAfter(id: number): void {
    this.db.exec("INSERT INTO sqlite_sequence (name, seq) SELECT 'segments', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'segments')");
    this.db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'segments'").run(id);
  }

  public addSegment(row: Omit<SegmentRow, 'id'>): number {
    const res = this.db
      .prepare(
        `INSERT INTO segments (camera_id, role, start_us, end_us, path, bytes, codec, codec_string, width, height, video_pid, audio_pid, keyframes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.camera_id,
        row.role,
        row.start_us,
        row.end_us,
        this.storedPath(row.path),
        row.bytes,
        row.codec,
        row.codec_string,
        row.width,
        row.height,
        row.video_pid,
        row.audio_pid,
        row.keyframes,
      );
    return Number(res.lastInsertRowid);
  }

  /**
   * A file below the recordings directory is stored by its place in it, with `/` on every system: the archive can
   * then be mounted or moved elsewhere as a whole. Rows already written keep the path they have.
   */
  private storedPath(path: string): string {
    if (!this.recordingsDir) return path;
    const below = relative(this.recordingsDir, path);
    return below && !below.startsWith('..') && !isAbsolutePath(below) ? below.split(sep).join('/') : path;
  }

  /**
   * Where the file of a segment is now: everything that opens, sizes or removes one asks here. A stored path that
   * is not absolute lies below the recordings directory. An absolute one (rows of older versions, a file outside
   * the recordings directory) is used as it is while the file is there; when it is not, the archive was moved (the
   * volume mounted elsewhere, a folder renamed) and the file is looked for at the same place below the recordings
   * directory of today. Without this playback of a moved archive was silently empty and retention deleted the rows
   * and left the files.
   */
  public file(segment: Pick<SegmentRow, 'path'>): string {
    const stored = segment.path;
    if (!this.recordingsDir) return stored;
    if (!isAbsolutePath(stored)) return join(this.recordingsDir, stored);
    if (existsSync(stored)) return stored;
    // …/recordings/<camera>/<day>/<file>, written on this system or another
    const parts = stored.split(/[\\/]/);
    return parts.length > 4 && parts.at(-4) === 'recordings' ? join(this.recordingsDir, ...parts.slice(-3)) : stored;
  }

  /** The row with `path` being the place of its file now, for what reads a file by its row (reader.ts, export.ts). */
  public located(segment: SegmentRow): SegmentRow {
    return { ...segment, path: this.file(segment) };
  }

  public updateSegment(id: number, endUs: number, bytes: number, keyframes: string): void {
    this.db.prepare('UPDATE segments SET end_us = ?, bytes = ?, keyframes = ? WHERE id = ?').run(endUs, bytes, keyframes, id);
  }

  public segments(cameraId: string, role: string, startUs: number, endUs: number): SegmentRow[] {
    this.rangeSegments ??= this.db.prepare(`SELECT * FROM segments WHERE ${streamFrom} AND start_us <= ? ORDER BY start_us, id`);
    return this.rangeSegments.all(cameraId, role, startUs, endUs) as unknown as SegmentRow[];
  }

  /** Search backwards from the last possible start, including earlier files that overlap a gap. */
  public readonly anySegmentSql = `SELECT 1 FROM segments WHERE ${streamFrom} AND start_us <= ? ORDER BY start_us DESC LIMIT 1`;

  public hasSegments(cameraId: string, role: string, startUs: number, endUs: number): boolean {
    this.anySegment ??= this.db.prepare(this.anySegmentSql);
    return this.anySegment.get(cameraId, role, startUs, endUs) !== undefined;
  }

  /** The segment containing `tsUs`, else the first one starting after it. */
  public segmentAt(cameraId: string, role: string, tsUs: number): SegmentRow | undefined {
    // Choose the id in the covering index first, in the same order as nextSegment. Only read one row of keyframes.
    this.seekSegment ??= this.db.prepare(`SELECT * FROM segments WHERE id = (
      SELECT id FROM segments INDEXED BY segments_camera_span WHERE ${streamFrom} ORDER BY start_us, id LIMIT 1)`);
    return this.seekSegment.get(cameraId, role, tsUs) as SegmentRow | undefined;
  }

  public nextSegment(cameraId: string, role: string, afterId: number, afterStartUs: number): SegmentRow | undefined {
    return (this.db
      .prepare('SELECT * FROM segments WHERE camera_id = ? AND role = ? AND start_us >= ? AND (start_us > ? OR id > ?) ORDER BY start_us, id LIMIT 1')
      .get(cameraId, role, afterStartUs, afterStartUs, afterId) ?? undefined) as SegmentRow | undefined;
  }

  public segment(id: number): SegmentRow | undefined {
    return (this.db.prepare('SELECT * FROM segments WHERE id = ?').get(id) ?? undefined) as SegmentRow | undefined;
  }

  /**
   * `after`: only the rows past this one in the same order (start, then id). A file the retention cannot delete keeps
   * its row, and without a place to go on from the next read began with that row again: a pass went round it for good.
   */
  public oldestSegments(limit: number, after?: Pick<SegmentRow, 'start_us' | 'id'>): SegmentRow[] {
    if (!after) return this.db.prepare(`SELECT * FROM segments WHERE ${NOT_KEPT} ORDER BY start_us, id LIMIT ?`).all(limit) as unknown as SegmentRow[];
    return this.db
      .prepare(`SELECT * FROM segments WHERE start_us >= ? AND (start_us > ? OR id > ?) AND ${NOT_KEPT} ORDER BY start_us, id LIMIT ?`)
      .all(after.start_us, after.start_us, after.id, limit) as unknown as SegmentRow[];
  }

  /** Every camera and stream with a file in the archive, from the index alone (a seek to the next one, not a read of all). */
  public streams(): { cameraId: string; role: string }[] {
    type Stream = { camera_id: string; role: string } | undefined;
    const next = this.db.prepare(
      'SELECT camera_id, role FROM segments INDEXED BY segments_camera_span WHERE (camera_id, role) > (?, ?) ORDER BY camera_id, role LIMIT 1',
    );
    const found: { cameraId: string; role: string }[] = [];
    for (let row = next.get('', '') as Stream; row; row = next.get(row.camera_id, row.role) as Stream) found.push({ cameraId: row.camera_id, role: row.role });
    return found;
  }

  /** The oldest files of one stream, before a time when it is given, past `after`; those kept for a favourite left out. */
  public oldestOfStream(cameraId: string, role: string, limit: number, opts: { beforeUs?: number; after?: Pick<SegmentRow, 'start_us' | 'id'> } = {}): SegmentRow[] {
    const { beforeUs = Number.MAX_SAFE_INTEGER, after = { start_us: 0, id: 0 } } = opts;
    return this.db
      .prepare(
        `SELECT * FROM segments WHERE camera_id = ? AND role = ? AND start_us >= ? AND (start_us > ? OR id > ?) AND start_us < ? AND end_us < ?
           AND ${NOT_KEPT} ORDER BY start_us, id LIMIT ?`,
      )
      .all(cameraId, role, after.start_us, after.start_us, after.id, beforeUs, beforeUs, limit) as unknown as SegmentRow[];
  }

  /** Whether a stream has all of a time but `missingUs`, from the index alone. */
  public covered(cameraId: string, role: string, startUs: number, endUs: number, missingUs: number): boolean {
    const rows = this.db
      .prepare(`SELECT start_us, end_us FROM segments INDEXED BY segments_camera_span WHERE ${streamFrom} AND start_us < ? ORDER BY start_us`)
      .iterate(cameraId, role, startUs, endUs) as Iterable<{ start_us: number; end_us: number }>;
    let missing = 0;
    let at = startUs;
    for (const row of rows) {
      if (row.start_us > at) missing += row.start_us - at;
      at = Math.max(at, row.end_us);
      if (missing > missingUs) return false;
    }
    return missing + Math.max(0, endUs - at) <= missingUs;
  }

  /** Bytes a second of each stream of a camera, by its newest files. */
  public streamRates(cameraId: string, files = 60): Map<string, number> {
    const newest = 'SELECT bytes, end_us - start_us AS span FROM segments WHERE camera_id = ? AND role = ? ORDER BY start_us DESC LIMIT ?';
    const rows = this.db.prepare(`SELECT SUM(bytes) AS bytes, SUM(span) AS span FROM (${newest})`);
    const rates = new Map<string, number>();
    for (const role of ['high', 'mid', 'low']) {
      const row = rows.get(cameraId, role, files) as { bytes: number | null; span: number | null };
      if (row.bytes && row.span) rates.set(role, row.bytes / (row.span / 1_000_000));
    }
    return rates;
  }

  /** What a stream of a camera is recorded as, by its newest files; undefined when it has none. */
  public streamQuality(cameraId: string, role: string, files = 60): MeasuredStream | undefined {
    const rows = this.db
      .prepare('SELECT width, height, codec, bytes, end_us - start_us AS span FROM segments WHERE camera_id = ? AND role = ? ORDER BY start_us DESC LIMIT ?')
      .all(cameraId, role, files) as { width: number; height: number; codec: string; bytes: number; span: number }[];
    const newest = rows[0];
    if (!newest) return undefined;
    // the camera was set up anew within the hour: the files from before say nothing of how it records now
    const other = rows.findIndex((row) => row.width !== newest.width || row.height !== newest.height || row.codec !== newest.codec);
    const same = (other < 0 ? rows : rows.slice(0, other)).filter((row) => row.span > 0);
    const span = same.reduce((sum, row) => sum + row.span, 0);
    if (!span) return undefined;
    const kbps = (bytes: number, us: number) => (bytes * 8) / (us / 1_000_000) / 1000;
    // a file of a moment (the camera connected again) is one key frame long: its rate is no measure of anything
    const whole = same.filter((row) => row.span >= 5_000_000);
    const average = kbps(same.reduce((sum, row) => sum + row.bytes, 0), span);
    return {
      role,
      width: newest.width,
      height: newest.height,
      codec: newest.codec,
      kbps: Math.round(average),
      peakKbps: Math.round(whole.length ? Math.max(...whole.map((row) => kbps(row.bytes, row.span))) : average),
      keyframeSec: this.keyframeInterval(cameraId, role),
    };
  }

  /** Seconds between the key frames of a stream, by its newest files; undefined while there is nothing to tell it by. */
  private keyframeInterval(cameraId: string, role: string): number | undefined {
    const rows = this.db
      .prepare('SELECT keyframes, end_us FROM segments WHERE camera_id = ? AND role = ? ORDER BY start_us DESC LIMIT 3')
      .all(cameraId, role) as { keyframes: string; end_us: number }[];
    let us = 0;
    let steps = 0;
    for (const row of rows) {
      const times = parseKeyframes(row.keyframes).map((key) => key.tsUs);
      if (!times.length) continue;
      // one key frame in a whole file: the next is at least as far as the file goes on
      us += times.length > 1 ? times[times.length - 1] - times[0] : row.end_us - times[0];
      steps += Math.max(1, times.length - 1);
    }
    return us > 0 ? Math.round((us / steps / 1_000_000) * 10) / 10 : undefined;
  }

  // --- files kept for a favourite ---

  /** When the favourite events and the events of the favourite episodes were. */
  // Drive the joins from the sparse favourite indexes. SQLite otherwise walks every member
  // and reads its event on a cold disk, even when no episode has been marked.
  public favoriteSpans(): { camera_id: string; start_ms: number; end_ms: number | null }[] {
    return this.db
      .prepare(
        `SELECT camera_id, start_ms, end_ms FROM events WHERE favorite = 1
         UNION ALL
         SELECT e.camera_id, e.start_ms, e.end_ms FROM episodes p INDEXED BY episodes_favorite
         CROSS JOIN episode_members m ON m.episode_id = p.id CROSS JOIN events e ON e.id = m.event_id WHERE p.favorite = 1`,
      )
      .all() as unknown as { camera_id: string; start_ms: number; end_ms: number | null }[];
  }

  /** The files kept for a favourite, the newest first. */
  public keptSegments(): SegmentRow[] {
    return this.db.prepare('SELECT s.* FROM kept_segments k CROSS JOIN segments s ON s.id = k.id ORDER BY s.start_us DESC, s.id DESC').all() as unknown as SegmentRow[];
  }

  public keepSegment(id: number, keep = true): void {
    this.db.prepare(keep ? 'INSERT OR IGNORE INTO kept_segments (id) VALUES (?)' : 'DELETE FROM kept_segments WHERE id = ?').run(id);
  }

  /** The bytes kept for favourites, by camera. */
  public keptBytes(): Map<string, number> {
    const rows = this.db.prepare('SELECT s.camera_id, SUM(s.bytes) AS bytes FROM kept_segments k CROSS JOIN segments s ON s.id = k.id GROUP BY s.camera_id').all();
    return new Map(rows.map((row) => [String(row.camera_id), Number(row.bytes)]));
  }

  public segmentsBefore(cutoffUs: number, limit: number, after?: Pick<SegmentRow, 'start_us' | 'id'>): SegmentRow[] {
    // a segment that ended before the cutoff started before it: `start_us <` reads only the old end of segments_time.
    // With `end_us <` alone every row was read, on each retention pass: at a start on a cold HDD it held the recorder's
    // loop ~50 s, and every call to it timed out meanwhile
    if (!after) {
      return this.db
        .prepare(`SELECT * FROM segments WHERE start_us < ? AND end_us < ? AND ${NOT_KEPT} ORDER BY start_us, id LIMIT ?`)
        .all(cutoffUs, cutoffUs, limit) as unknown as SegmentRow[];
    }
    return this.db
      .prepare(`SELECT * FROM segments WHERE start_us < ? AND end_us < ? AND start_us >= ? AND (start_us > ? OR id > ?) AND ${NOT_KEPT} ORDER BY start_us, id LIMIT ?`)
      .all(cutoffUs, cutoffUs, after.start_us, after.start_us, after.id, limit) as unknown as SegmentRow[];
  }

  /** The sizes of the segments of these ids that are still there (the files the retention could not delete). */
  public segmentBytes(ids: number[]): { id: number; bytes: number }[] {
    if (!ids.length) return [];
    return this.db.prepare('SELECT id, bytes FROM segments WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as unknown as {
      id: number;
      bytes: number;
    }[];
  }

  /**
   * The path of every segment, as stored, by id: what the look for files without a row reads (index.ts). A portion at
   * a time, each ended by its time (portions.ts): 5000 rows a portion were 1000 pages of the bench's database, seconds
   * of a cold hard disk with the recorder standing.
   */
  public eachSegmentPath(take: (path: string) => void, now?: () => number): Promise<void> {
    const select = this.db.prepare('SELECT id, path FROM segments WHERE id > ? ORDER BY id LIMIT ?');
    return inPortions(
      (after, limit) => select.iterate(after, limit) as Iterable<{ id: number; path: string }>,
      (row) => {
        take(row.path);
        return Number(row.id);
      },
      now,
    );
  }

  public deleteSegment(id: number): void {
    this.db.prepare('DELETE FROM segments WHERE id = ?').run(id);
  }

  /** Bounded index probes. A large history can also exist without any remaining video. */
  public largeArchive(): boolean {
    return !!(this.db.prepare('SELECT 1 FROM segments ORDER BY start_us LIMIT 1 OFFSET 512').get() ??
      this.db.prepare('SELECT 1 FROM events ORDER BY start_ms LIMIT 1 OFFSET 512').get());
  }

  /** Without the files kept for favourites (keptBytes): one of last year is not the depth of the archive nor its pace. */
  public cameraStats(): CameraStats[] {
    return this.db
      .prepare(
        `SELECT camera_id, SUM(bytes) AS bytes, COUNT(*) AS count, MIN(start_us) AS oldest, MAX(end_us) AS newest
         FROM segments WHERE ${NOT_KEPT} GROUP BY camera_id`,
      )
      .all() as unknown as CameraStats[];
  }

  public totalBytes(): number {
    return Number((this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS b FROM segments').get() as { b: number }).b);
  }

  /** One snapshot of the covering index for a large on-disk archive. A separate WAL reader lets
   * the recorder insert and close files between portions without changing the rows under this cursor. */
  private async readSizes(sample?: ArchiveSample): Promise<CameraStats[]> {
    const reader = new DatabaseSync(this.path, { readOnly: true });
    try {
      const byCamera = new Map<string, CameraStats>();
      const kept = new Set(reader.prepare('SELECT id FROM kept_segments').all().map((row) => Number(row.id)));
      const query = reader.prepare('SELECT id, camera_id, start_us, end_us, bytes FROM segments INDEXED BY segments_camera_sum');
      let until = performance.now() + 16;
      let count = 0;
      for (const row of query.iterate() as Iterable<Pick<SegmentRow, 'id' | 'camera_id' | 'start_us' | 'end_us' | 'bytes'>>) {
        if (kept.has(row.id)) continue;
        sample?.add(row.start_us, row.bytes, row.camera_id);
        const stats = byCamera.get(row.camera_id);
        if (stats) {
          stats.bytes += row.bytes;
          stats.count++;
          stats.oldest = Math.min(stats.oldest, row.start_us);
          stats.newest = Math.max(stats.newest, row.end_us);
        } else {
          byCamera.set(row.camera_id, { camera_id: row.camera_id, count: 1, bytes: row.bytes, oldest: row.start_us, newest: row.end_us });
        }
        if (++count >= 512 || performance.now() >= until) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          until = performance.now() + 16;
          count = 0;
        }
      }
      return [...byCamera.values()];
    } finally {
      reader.close();
    }
  }

  private canReadSizesInPortions(): boolean {
    return !!this.path && this.path !== ':memory:' && this.largeArchive();
  }

  public async storageSizes(sample?: ArchiveSample): Promise<CameraStats[]> {
    if (this.canReadSizesInPortions()) return this.readSizes(sample);
    if (sample) {
      // At most 512 segments for a small on-disk database. No await between the two reads.
      const rows = this.db.prepare(`SELECT camera_id, start_us, bytes FROM segments WHERE ${NOT_KEPT}`).iterate();
      for (const row of rows) sample.add(Number(row.start_us), Number(row.bytes), String(row.camera_id));
    }
    return this.cameraStats();
  }

  /** The whole archive, the files kept for favourites too. */
  public async retentionBytes(): Promise<number> {
    if (!this.canReadSizesInPortions()) return this.totalBytes();
    const kept = [...this.keptBytes().values()].reduce((sum, bytes) => sum + bytes, 0);
    return (await this.readSizes()).reduce((sum, row) => sum + row.bytes, kept);
  }

  public recordingDays(cameraId: string, fromUs: number, toUs: number): number[] {
    return (
      this.db.prepare('SELECT start_us, end_us FROM segments WHERE camera_id = ? AND end_us >= ? AND start_us < ?').all(cameraId, fromUs, toUs) as {
        start_us: number;
        end_us: number;
      }[]
    ).flatMap((r) => [r.start_us, r.end_us]);
  }

  // --- events ---
  public upsertEvent(event: RecordedEvent, favorite?: boolean): void {
    const existing = this.db.prepare('SELECT favorite FROM events WHERE id = ?').get(event.id) as { favorite: number } | undefined;
    this.db
      .prepare('INSERT OR REPLACE INTO events (id, camera_id, start_ms, end_ms, state, data, favorite) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        event.id,
        event.cameraId,
        event.startTime,
        event.endTime ?? null,
        event.state,
        JSON.stringify(event),
        favorite === undefined ? (existing?.favorite ?? 0) : favorite ? 1 : 0,
      );
  }

  /**
   * Events recorded before VION 2.6.1 kept a module's question among their types when it was answered only «нет»
   * («играет в компьютер» on every event the module looked at): the filter by type, the search and the counts by type
   * found the boy not playing too. Takes such a question out of the types of up to `limit` events after the rowid
   * `after`; `next` is where to go on, undefined at the end. The answers stay on the segments.
   */
  public dropNoAnswerTypes(after: number, limit = 500): { changed: number; next: number | undefined } {
    // only an event with a «нет» answer can have one to take out: the rest are not read
    const rows = this.db.prepare('SELECT rowid, data FROM events WHERE rowid > ? AND instr(data, ?) > 0 ORDER BY rowid LIMIT ?').all(after, ': нет"', limit) as {
      rowid: number;
      data: string;
    }[];
    const update = this.db.prepare('UPDATE events SET data = ? WHERE rowid = ?');
    let changed = 0;
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        const event = JSON.parse(row.data) as RecordedEvent;
        const types = typesWithoutNo(event);
        if (!types) continue;
        update.run(JSON.stringify({ ...event, types }), row.rowid);
        changed++;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { changed, next: rows.length === limit ? rows[rows.length - 1].rowid : undefined };
  }

  /**
   * Files whose row ends more than `gapUs` past their last keyframe, among up to `limit` rows after the id `after`
   * (`next`: where to go on, undefined at the end): before NVR 0.22.10 a file was closed by the clock, and one whose
   * stream stopped with its connection open was said to be recorded for as long as it stayed open.
   */
  public endingLate(after: number, gapUs: number, limit = 200): { rows: SegmentRow[]; next: number | undefined } {
    const scanned = this.db.prepare('SELECT * FROM segments WHERE id > ? ORDER BY id LIMIT ?').all(after, limit) as unknown as SegmentRow[];
    const rows = scanned.filter((row) => {
      const last = parseKeyframes(row.keyframes).at(-1);
      return last !== undefined && row.end_us - last.tsUs > gapUs;
    });
    return { rows, next: scanned.length === limit ? scanned[scanned.length - 1].id : undefined };
  }

  /** Ends the row of a file at `endUs` if it still ends at `was` (its recorder may have written it since it was read). */
  public endSegmentAt(id: number, endUs: number, was: number): boolean {
    return Number(this.db.prepare('UPDATE segments SET end_us = ? WHERE id = ? AND end_us = ?').run(endUs, id, was).changes) > 0;
  }

  public event(id: string): EventRow | undefined {
    return (this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) ?? undefined) as EventRow | undefined;
  }

  public events(opts: {
    cameraIds?: string[];
    startMs?: number;
    endMs?: number;
    startedSinceMs?: number;
    before?: number;
    favoritesOnly?: boolean;
    state?: string;
    limit: number;
  }): EventRow[] {
    return this.eventPage('*', opts) as EventRow[];
  }

  /**
   * The same page as `events()`, of two values per event instead of its whole JSON: counting events needs their
   * types and the number of their segments, and the database reads these in half the time it takes to parse the
   * events in JavaScript. (Not so for what lies deeper, the detections and their scores: measured, the database
   * was slower at those, so a filter on them still parses.)
   */
  public eventDigests(opts: Parameters<Store['events']>[0]): EventDigest[] {
    const columns = "id, camera_id, start_ms, end_ms, json_extract(data, '$.types') AS types, json_array_length(data, '$.segments') AS segments";
    return this.eventPage(columns, opts) as EventDigest[];
  }

  /**
   * The types of the events of a while (labels, triggers, the questions modules answered) with the events of each, or
   * with `attributes` the attribute types of their segments alone: read by the database from the JSON, so a month of a
   * busy recorder is not parsed event by event, and none is left out by a page of the newest.
   */
  /** `attributes`: the attribute types of the segments instead; `answers`: their labels («поза: лежит», «Анна»). */
  public eventTypeCounts(opts: { cameraIds?: string[]; startMs: number; endMs: number }): Map<string, number> {
    const { where, args } = this.typesWhere(opts);
    const sql = `SELECT t.value AS name, COUNT(*) AS n FROM events e, json_each(e.data, '$.types') t WHERE ${where} GROUP BY name`;
    const rows = this.db.prepare(sql).all(...args) as unknown as { name: unknown; n: number }[];
    return new Map(rows.filter((row) => typeof row.name === 'string' && row.name).map((row) => [row.name as string, Number(row.n)]));
  }

  /**
   * The attribute types (the questions of modules, faces, plates) of the events of a while and their labels (the
   * answers), each with how many events have it. One pass over the JSON of the segments for both: two took 2 s each of
   * the plugin's thread for a month of a busy recorder, on every question the assistant was asked.
   */
  public attributeCounts(opts: { cameraIds?: string[]; startMs: number; endMs: number }): { types: Map<string, number>; answers: Map<string, number> } {
    const { where, args } = this.typesWhere(opts);
    const sql =
      "WITH a AS MATERIALIZED (SELECT DISTINCT e.id AS id, json_extract(a.value, '$.type') AS type, json_extract(a.value, '$.label') AS label " +
      `FROM events e, json_each(e.data, '$.segments') s, json_each(s.value, '$.attributes') a WHERE ${where}) ` +
      "SELECT 'type' AS kind, type AS name, COUNT(DISTINCT id) AS n FROM a GROUP BY type " +
      "UNION ALL SELECT 'answer', label, COUNT(DISTINCT id) FROM a GROUP BY label";
    const rows = this.db.prepare(sql).all(...args) as unknown as { kind: string; name: unknown; n: number }[];
    const types = new Map<string, number>();
    const answers = new Map<string, number>();
    for (const row of rows) if (typeof row.name === 'string' && row.name) (row.kind === 'type' ? types : answers).set(row.name, Number(row.n));
    return { types, answers };
  }

  private typesWhere(opts: { cameraIds?: string[]; startMs: number; endMs: number }): { where: string; args: (string | number)[] } {
    const where = [`(${stillOn('e.')} OR COALESCE(e.end_ms, e.start_ms) >= ?)`, 'e.start_ms <= ?'];
    const args: (string | number)[] = [opts.startMs, opts.endMs];
    if (opts.cameraIds?.length) {
      where.push(`e.camera_id IN (${opts.cameraIds.map(() => '?').join(',')})`);
      args.push(...opts.cameraIds);
    }
    return { where: where.join(' AND '), args };
  }

  /**
   * A short timeline window often has fewer events than LIMIT. Walking backwards by start time
   * then fetched every old event just to check its end. Seek to each camera's first possible end
   * instead. Include active rows separately, even those which started long before the window.
   * For large windows the start index wins on paging. Probe only a bounded slice of the end index.
   */
  private recentEnds(cameraIds: string[] | undefined, startMs: number, limit: number): { sql: string; args: (string | number)[]; more: boolean } | undefined {
    const cameras = cameraIds?.length
      ? cameraIds.map(() => '?').join(',')
      : `
      WITH RECURSIVE cameras(id) AS (
        SELECT MIN(camera_id) FROM events
        UNION ALL SELECT (SELECT MIN(camera_id) FROM events WHERE camera_id > cameras.id) FROM cameras WHERE id IS NOT NULL
      ) SELECT id FROM cameras`;
    const ends = `SELECT rowid FROM events INDEXED BY events_camera_end
      WHERE camera_id IN (${cameras}) AND COALESCE(end_ms, start_ms) >= ?`;
    const args = [...(cameraIds ?? []), startMs];
    if (this.db.prepare(`${ends} LIMIT 1 OFFSET 2048`).get(...args)) return;
    return {
      more: !!this.db.prepare(`${ends} LIMIT 1 OFFSET ?`).get(...args, limit),
      sql: `rowid IN (${ends} UNION ALL SELECT rowid FROM events INDEXED BY events_active WHERE state = 'active')`,
      args,
    };
  }

  private eventPage(columns: string, opts: Parameters<Store['events']>[0]): unknown[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.cameraIds?.length) {
      where.push(`camera_id IN (${opts.cameraIds.map(() => '?').join(',')})`);
      args.push(...opts.cameraIds);
    }
    if (opts.startMs !== undefined) {
      // in brackets: the conditions are joined by AND, an OR outside them let the events of other cameras in
      where.push(`(${stillOn()} OR COALESCE(end_ms, start_ms) >= ?)`);
      args.push(opts.startMs);
    }
    if (opts.endMs !== undefined) {
      where.push('start_ms <= ?');
      args.push(opts.endMs);
    }
    if (opts.startedSinceMs !== undefined) {
      where.push('start_ms >= ?');
      args.push(opts.startedSinceMs);
    }
    if (opts.before !== undefined) {
      where.push('start_ms < ?');
      args.push(opts.before);
    }
    if (opts.favoritesOnly) where.push('favorite = 1');
    if (opts.state) {
      where.push('state = ?');
      args.push(opts.state);
    }
    // NOT INDEXED makes SQLite seek by the candidate rowids instead of filtering the entire time index.
    // Keep the original conditions for camera permissions, live rows and the exact boundary of a tie.
    const recent = opts.startMs !== undefined && opts.startedSinceMs === undefined ? this.recentEnds(opts.cameraIds, opts.startMs, opts.limit) : undefined;
    const page = (source: string, conditions: string[], values: (string | number)[], limit: number) =>
      this.db
        .prepare(`SELECT ${columns} FROM ${source} ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY start_ms DESC LIMIT ?`)
        .all(...values, limit) as unknown as { id: string; start_ms: number }[];
    let rows: { id: string; start_ms: number }[];
    if (!recent) rows = page('events', where, args, opts.limit);
    else if (!recent.more) rows = page('events NOT INDEXED', [recent.sql, ...where], [...recent.args, ...args], opts.limit);
    else {
      // More events in the window than the page takes: sorting them by start read every one of them from the disk (1.2 s
      // for the 41 newest of a day, 3.6 s for a day a week back, on 5400 rpm). Those that started in the window come in
      // order from the start index; the few that began before it are looked for only when these run out.
      rows = page('events', [...where, 'start_ms >= ?'], [...args, opts.startMs!], opts.limit);
      if (rows.length < opts.limit) {
        const earlier = 'rowid NOT IN (SELECT rowid FROM events INDEXED BY events_time WHERE start_ms >= ?)';
        rows.push(...page('events NOT INDEXED', [recent.sql, earlier, ...where], [...recent.args, opts.startMs!, ...args], opts.limit - rows.length));
      }
    }
    // the next page is asked for with `before` = the start of the last row, a strict `<`: events that started in the
    // same millisecond as that row and did not fit under LIMIT would never be listed, so a full page takes them too
    if (rows.length > 0 && rows.length === opts.limit) {
      const lastMs = rows[rows.length - 1].start_ms;
      const listed = new Set(rows.filter((r) => r.start_ms === lastMs).map((r) => r.id));
      const tied = this.db.prepare(`SELECT ${columns} FROM events WHERE ${[...where, 'start_ms = ?'].join(' AND ')}`).all(...args, lastMs) as unknown as typeof rows;
      for (const row of tied) if (!listed.has(row.id)) rows.push(row);
    }
    return rows;
  }

  public setFavorite(id: string, favorite: boolean): void {
    this.db.prepare('UPDATE events SET favorite = ? WHERE id = ?').run(favorite ? 1 : 0, id);
  }

  public deleteEvent(id: string): void {
    this.db.prepare('DELETE FROM events WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM event_trace WHERE event_id = ?').run(id);
  }

  public queueCleanup(kind: 'event' | 'episode' | 'face', id: string, cameraId = ''): void {
    this.db.prepare('INSERT OR IGNORE INTO pending_cleanup(kind, item_id, camera_id) VALUES (?, ?, ?)').run(kind, id, cameraId);
  }

  public pendingCleanup(after: number): { seq: number; kind: string; item_id: string; camera_id: string }[] {
    return this.db.prepare('SELECT * FROM pending_cleanup WHERE seq > ? ORDER BY seq LIMIT 100').all(after) as unknown as {
      seq: number; kind: string; item_id: string; camera_id: string;
    }[];
  }

  public finishCleanup(seq: number): void {
    this.db.prepare('DELETE FROM pending_cleanup WHERE seq = ?').run(seq);
  }

  /** The start of the oldest video left of each camera that has any (ms). */
  public oldestVideo(): Map<string, number> {
    // Seek straight to the next camera's first frame. GROUP BY walked every file in the archive.
    const next = this.db.prepare(`SELECT camera_id, start_us FROM segments WHERE camera_id > ? AND ${NOT_KEPT} ORDER BY camera_id, start_us LIMIT 1`);
    type First = { camera_id: string; start_us: number } | undefined;
    let row = this.db.prepare(`SELECT camera_id, start_us FROM segments WHERE ${NOT_KEPT} ORDER BY camera_id, start_us LIMIT 1`).get() as First;
    const oldest = new Map<string, number>();
    while (row) {
      oldest.set(row.camera_id, Math.floor(Number(row.start_us) / 1000));
      row = next.get(row.camera_id) as First;
    }
    return oldest;
  }

  /** The events of a camera that ended from one time to another with a trace (cameraId, sinceMs, beforeMs, limit). */
  public readonly pruneTracesSql =
    'SELECT id FROM events e WHERE camera_id = ? AND COALESCE(end_ms, start_ms) >= ? AND COALESCE(end_ms, start_ms) < ? ' +
    // a favourite keeps its recording, and the trace is drawn over it
    'AND EXISTS (SELECT 1 FROM event_trace t WHERE t.event_id = e.id) AND e.favorite = 0 LIMIT ?';

  /**
   * Deletes the detection trace of a camera's events that ended before a time (and from `sinceMs`, where a pass before
   * left off: every pass read every old event of the camera), at most `limit` events a call (a trace is a few hundred
   * rows: one big delete held the database for seconds). The events stay. Answers the events cleared.
   */
  public pruneTracesBefore(cameraId: string, beforeMs: number, limit: number, sinceMs = 0): number {
    const ids = (this.db.prepare(this.pruneTracesSql).all(cameraId, sinceMs, beforeMs, limit) as { id: string }[]).map((row) => row.id);
    if (!ids.length) return 0;
    this.db.prepare(`DELETE FROM event_trace WHERE event_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
    return ids.length;
  }

  /** The bytes of the pages in use, the free ones left out: two pragmas, not a count (cheap on any size). */
  public usedBytes(): number {
    const one = (sql: string) => Number(Object.values(this.db.prepare(sql).get() as Record<string, number>)[0]);
    return (one('PRAGMA page_count') - one('PRAGMA freelist_count')) * one('PRAGMA page_size');
  }

  /** The ended events with a trace, oldest first (limit): from the index events_state_time and the trace's by event. */
  public readonly oldestTracedSql =
    "SELECT id FROM events e WHERE state = 'ended' AND EXISTS (SELECT 1 FROM event_trace t WHERE t.event_id = e.id) ORDER BY start_ms LIMIT ?";

  /** Clears the traces of up to `limit` oldest events that have one; the events stay. Answers the events cleared. */
  public pruneOldestTraces(limit: number): number {
    const ids = (this.db.prepare(this.oldestTracedSql).all(limit) as { id: string }[]).map((row) => row.id);
    if (!ids.length) return 0;
    this.db.prepare(`DELETE FROM event_trace WHERE event_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
    return ids.length;
  }

  // --- detection trace ---
  /**
   * The trace tick nearest a time of each event of a camera about it (`spanMs` either side): what the camera tracked
   * then (its `world`). The events are looked for among those that started up to `longestMs` before it.
   */
  public traceNear(cameraId: string, atMs: number, spanMs: number, longestMs: number): { eventId: string; data: string }[] {
    const events = this.db
      .prepare('SELECT id FROM events WHERE camera_id = ? AND start_ms BETWEEN ? AND ? AND (end_ms IS NULL OR end_ms >= ?)')
      .all(cameraId, atMs - longestMs, atMs + spanMs, atMs - spanMs) as { id: string }[];
    const tick = this.db.prepare('SELECT data FROM event_trace WHERE event_id = ? AND t_ms BETWEEN ? AND ? ORDER BY abs(t_ms - ?) LIMIT 1');
    const out: { eventId: string; data: string }[] = [];
    for (const { id } of events) {
      const row = tick.get(id, atMs - spanMs, atMs + spanMs, atMs) as { data: string } | undefined;
      if (row) out.push({ eventId: id, data: row.data });
    }
    return out;
  }

  /**
   * The events of a camera that overlap a time, newest first, ids and starts alone; and the ticks of one of them. For a
   * reader of its own (archiveReader): a week of traces is read between the recorder's writes.
   */
  public static eventsAbout(db: DatabaseSync, cameraId: string, fromMs: number, beforeMs: number, longestMs: number): { id: string; startMs: number }[] {
    return db
      .prepare(
        `SELECT id, start_ms AS startMs FROM events INDEXED BY events_camera_time
         WHERE camera_id = ? AND start_ms >= ? AND start_ms < ? AND (${stillOn()} OR COALESCE(end_ms, start_ms) >= ?) ORDER BY start_ms DESC`,
      )
      .all(cameraId, fromMs - longestMs, beforeMs, fromMs) as { id: string; startMs: number }[];
  }

  public static ticksOf(db: DatabaseSync, eventId: string): string[] {
    return (db.prepare('SELECT data FROM event_trace WHERE event_id = ? ORDER BY t_ms, rowid').all(eventId) as { data: string }[]).map((row) => row.data);
  }

  /** The ticks of an event thinned evenly to `most` at most: an event of an hour has tens of thousands. */
  public ticksThinned(eventId: string, most: number): string[] {
    const every = Math.max(1, Math.ceil(this.traceCount(eventId) / most));
    return (
      this.db
        .prepare('SELECT data FROM (SELECT data, row_number() OVER (ORDER BY t_ms, rowid) AS n FROM event_trace WHERE event_id = ?) WHERE (n - 1) % ? = 0 ORDER BY n')
        .all(eventId, every) as { data: string }[]
    ).map((row) => row.data);
  }

  public static eventData(db: DatabaseSync, eventId: string): string | undefined {
    return (db.prepare('SELECT data FROM events WHERE id = ?').get(eventId) as { data: string } | undefined)?.data;
  }

  public addTrace(eventId: string, ticks: { tMs: number }[]): void {
    const insert = this.db.prepare('INSERT INTO event_trace (event_id, t_ms, data) VALUES (?, ?, ?)');
    this.db.exec('BEGIN');
    try {
      for (const tick of ticks) insert.run(eventId, Math.round(Number(tick.tMs) || 0), JSON.stringify(tick));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  public traceCount(eventId: string): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM event_trace WHERE event_id = ?').get(eventId) as { n: number }).n);
  }

  /** Ticks in time order (ties: arrival order). */
  public trace(eventId: string, offset: number, limit: number): string[] {
    return (
      this.db.prepare('SELECT data FROM event_trace WHERE event_id = ? ORDER BY t_ms, rowid LIMIT ? OFFSET ?').all(eventId, limit, offset) as { data: string }[]
    ).map((r) => r.data);
  }

  /** Number of ticks before `tMs`: the offset of the first tick at or after it. */
  public traceOffset(eventId: string, tMs: number): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM event_trace WHERE event_id = ? AND t_ms < ?').get(eventId, tMs) as { n: number }).n);
  }

  /** `of`: of these cameras only, or of all but these (cameras with days of their own). */
  public eventsBefore(cutoffMs: number, limit: number, of: { only?: string[]; except?: string[] } = {}): EventRow[] {
    const ids = of.only ?? of.except ?? [];
    const cameras = of.only || ids.length ? `AND camera_id ${of.only ? 'IN' : 'NOT IN'} (SELECT value FROM json_each(?))` : '';
    // a favorite episode keeps its events like a favorite event keeps itself; excluded here rather than
    // skipped by the caller, which would page over the same kept rows forever
    return this.db
      .prepare(
        `SELECT * FROM events WHERE start_ms < ? AND favorite = 0 ${cameras}
           AND id NOT IN (SELECT m.event_id FROM episodes e INDEXED BY episodes_favorite
                          CROSS JOIN episode_members m ON e.id = m.episode_id WHERE e.favorite = 1)
         ORDER BY start_ms LIMIT ?`,
      )
      .all(cutoffMs, ...(cameras ? [JSON.stringify(ids)] : []), limit) as unknown as EventRow[];
  }

  // --- episodes ---
  public upsertEpisode(row: EpisodeRow, eventIds: string[]): void {
    this.db
      .prepare(
        `INSERT INTO episodes (id, start_ms, end_ms, favorite, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET start_ms = excluded.start_ms, end_ms = excluded.end_ms, data = excluded.data`,
      )
      .run(row.id, row.start_ms, row.end_ms, row.favorite, row.data);
    this.db.prepare('DELETE FROM episode_members WHERE episode_id = ?').run(row.id);
    const add = this.db.prepare('INSERT OR IGNORE INTO episode_members (episode_id, event_id) VALUES (?, ?)');
    for (const eventId of eventIds) add.run(row.id, eventId);
  }

  public episode(id: string): EpisodeRow | undefined {
    return (this.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id) ?? undefined) as EpisodeRow | undefined;
  }

  /** Episodes overlapping [fromMs, toMs], newest first. */
  public episodes(opts: { fromMs: number; toMs: number; limit: number; favoritesOnly?: boolean }): EpisodeRow[] {
    return this.db
      .prepare(`SELECT * FROM episodes WHERE end_ms >= ? AND start_ms <= ? ${opts.favoritesOnly ? 'AND favorite = 1' : ''} ORDER BY start_ms DESC LIMIT ?`)
      .all(opts.fromMs, opts.toMs, opts.limit) as unknown as EpisodeRow[];
  }

  /** How many episodes overlap [fromMs, toMs]; with `cameraIds`, only those with an event of one of these cameras. */
  public episodeCount(opts: { fromMs: number; toMs: number; favoritesOnly?: boolean; cameraIds?: string[] }): number {
    const where = ['end_ms >= ?', 'start_ms <= ?'];
    const args: (string | number)[] = [opts.fromMs, opts.toMs];
    if (opts.favoritesOnly) where.push('favorite = 1');
    if (opts.cameraIds?.length) {
      where.push(
        `EXISTS (SELECT 1 FROM json_each(episodes.data, '$.episode.members') AS m
           WHERE json_extract(m.value, '$.cameraId') IN (${opts.cameraIds.map(() => '?').join(',')}))`,
      );
      args.push(...opts.cameraIds);
    }
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM episodes WHERE ${where.join(' AND ')}`).get(...args) as { n: number }).n);
  }

  /** Episodes ending at or after `sinceMs` (the ones still open when the NVR restarted). */
  public episodesEndingAfter(sinceMs: number): EpisodeRow[] {
    // put in order here: asked ORDER BY start_ms, SQLite walks every episode along the index of the starts instead of
    // taking the latest few by their ends
    const rows = this.db.prepare('SELECT * FROM episodes WHERE end_ms >= ?').all(sinceMs) as unknown as EpisodeRow[];
    return rows.sort((a, b) => a.start_ms - b.start_ms);
  }

  public episodeIdsOfEvents(eventIds: string[]): string[] {
    if (!eventIds.length) return [];
    const query = this.db.prepare('SELECT DISTINCT episode_id FROM episode_members WHERE event_id = ?');
    const ids = new Set<string>();
    for (const eventId of eventIds) for (const row of query.all(eventId) as { episode_id: string }[]) ids.add(row.episode_id);
    return [...ids];
  }

  public setEpisodeFavorite(id: string, favorite: boolean, data: string): void {
    this.db.prepare('UPDATE episodes SET favorite = ?, data = ? WHERE id = ?').run(favorite ? 1 : 0, data, id);
  }

  public deleteEpisode(id: string): void {
    this.db.prepare('DELETE FROM episode_members WHERE episode_id = ?').run(id);
    this.db.prepare('DELETE FROM episodes WHERE id = ?').run(id);
  }

  /**
   * Events still "active" that no update reached since `before` (a frame worker that crashed, an "end" the server
   * lost): ended at their last update. Without `before`, every active event: at the start of the plugin none is live.
   * Which ones they were, the newest last.
   */
  public closeStaleActive(before?: number): string[] {
    const rows = this.db
      .prepare(
        `UPDATE events SET state = 'ended',
           end_ms = COALESCE(json_extract(data, '$.lastUpdate'), start_ms),
           data = json_set(data, '$.state', 'ended', '$.endTime', COALESCE(json_extract(data, '$.lastUpdate'), start_ms))
         WHERE state = 'active'${before === undefined ? '' : " AND COALESCE(json_extract(data, '$.lastUpdate'), start_ms) < ?"}
         RETURNING id, end_ms`,
      )
      .all(...(before === undefined ? [] : [before])) as { id: string; end_ms: number }[];
    return rows.sort((a, b) => a.end_ms - b.end_ms).map((row) => row.id);
  }

  public activeEvents(cameraId: string): EventRow[] {
    return this.db.prepare("SELECT * FROM events WHERE camera_id = ? AND state = 'active'").all(cameraId) as unknown as EventRow[];
  }
}

/** Absolute on this system or the other one: an archive is also moved between a Windows and a Linux server. */
/**
 * The types of an event without a question answered there only «нет», as the server keeps them since VION 2.6.1;
 * undefined when none goes. A type a detection or a trigger gives stays whatever was answered.
 */
function typesWithoutNo(event: RecordedEvent): string[] | undefined {
  const segments = event.segments ?? [];
  const given = new Set<string>([...segments.flatMap((s) => (s.detections ?? []).map((d) => String(d.label))), ...(event.triggers ?? []).map((t) => String(t.type))]);
  // per type: whether any answer of it was other than «нет»
  const answered = new Map<string, boolean>();
  for (const segment of segments) {
    for (const { type, label } of segment.attributes ?? []) {
      if (typeof type !== 'string' || !type || typeof label !== 'string') continue;
      answered.set(type, (answered.get(type) ?? false) || label !== `${type}: нет`);
    }
  }
  const types = event.types ?? [];
  const kept = types.filter((type) => answered.get(type) !== false || given.has(type));
  return kept.length === types.length ? undefined : kept;
}

function isAbsolutePath(path: string): boolean {
  return posix.isAbsolute(path) || win32.isAbsolute(path);
}

export function parseKeyframes(json: string): Keyframe[] {
  return (JSON.parse(json) as [number, number][]).map(([offset, tsUs]) => ({ offset, tsUs }));
}
