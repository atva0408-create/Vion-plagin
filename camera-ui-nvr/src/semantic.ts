// Semantic search over recorded events: every CLIP image vector the server attaches to an event
// (one per object crop) lands in a SQLite table; a text query is encoded by a ClipDetection plugin
// and compared against the vectors of the same model. The vectors of a model are held by a compact
// index (vector-index.ts, as int8), which picks the candidates the table then scores exactly.

import { loadIndexes, VectorIndex } from './vector-index.js';

import type { IndexFilter } from './vector-index.js';
import { dot, fromBlob, normalize, toBlob } from './vectors.js';

import type { DatabaseSync } from 'node:sqlite';
import type { RecordedEvent, RecordedSegment } from './types.js';

export interface ClipSearchResult {
  eventId: string;
  cameraId: string;
  score: number;
  timestamp: number;
  label: string;
}

/** A picture of an object of a recorded moment, filed by its vector: the segment and the place among its attributes. */
export interface LookHit {
  eventId: string;
  cameraId: string;
  seg: number;
  attr: number;
  ts: number;
  /** raw cosine */
  score: number;
}

export interface ClipReindexStatus {
  running: boolean;
  total: number;
  done: number;
  skipped: number;
  error?: string;
}

export interface TextEmbedding {
  embedding: number[];
  embeddingModel: string;
  scoreBand?: [number, number];
}

export interface ImageEmbedding {
  embeddings: { embedding: number[] }[];
  embeddingModel: string;
  scoreBand?: [number, number];
}

/** What the NVR needs from a ClipDetection plugin. */
export interface ClipEncoder {
  getTextEmbedding(text: string): Promise<TextEmbedding>;
  /** `config.language`: the platform's language the query is in (ONNX/OpenVINO 1.7.0 put it into English for CLIP) */
  getTextEmbeddings?(text: string, config?: { language?: string }): Promise<TextEmbedding[]>;
  embedImages?(images: Uint8Array[], config?: Record<string, unknown>): Promise<(ImageEmbedding | undefined)[]>;
  /** Where the words are in each picture (camera-ui-onnx textfind.py, ONNX 1.7.0). */
  findInPictures?(text: string, images: Uint8Array[], config?: Record<string, unknown>): Promise<TextFindAnswer>;
}

export interface TextFindAnswer {
  query: string;
  /** the finder's models load: nothing looked at, ask again */
  loading?: boolean;
  foundScore?: number;
  pictures: { boxes: { x: number; y: number; width: number; height: number; score: number }[]; crop?: Uint8Array }[];
}

/** Whole-picture vectors from a re-index use this attribute slot. */
export const SCENE_ATTR = -1;
/** The pieces of an event the VION Video service saw (actions.ts) use the slots from here down: -2, -3, … */
export const PIECE_ATTR = -2;
/** Raw cosine band used when a plugin reports none (CLIP ViT-B/32 text-image). */
const DEFAULT_BAND: [number, number] = [0.15, 0.38];
/**
 * The vectors scored exactly for one query: every vector up to this many, beyond it the nearest by their int8 copies
 * (spec/vector-index.spec.ts: the 50 best of a full scan are among them, CLIP's text-to-picture cosines too).
 */
const CANDIDATES = 2000;

/** What a vector of no named object is called by the plugins: the picture itself, not what is in it. */
const NO_OBJECT = new Set(['', 'clip', 'image']);

/**
 * Raw cosine bands of one picture of an object against another, by the model and by whether it is a vehicle: vehicles of
 * one street are all alike to these models, things and animals are not. The middle of a band is what the page starts
 * from. Measured 2026-12-24 (found: another picture of the same one; strangers: of 1000 others), the models in the order
 * below: vehicles of 60 road cameras by day, night and rain (UA-DETRAC, 256 cars seen twice or more among 1673): the
 * middle finds 64 / 73 / 70 % with 3.3 / 2.7 / 2.3 strangers; things, 293 products of 12 kinds (Stanford Online Products):
 * 51 / 67 / 74 % with 3.9 / 3.1 / 3.4.
 */
const LOOK_BANDS: Record<string, { vehicle: [number, number]; other: [number, number] }> = {
  'clip-vit-base-patch32': { vehicle: [0.92, 0.97], other: [0.77, 0.93] },
  'clip-vit-base-patch32-datacomp': { vehicle: [0.8, 0.94], other: [0.58, 0.82] },
  'siglip-base-patch16-256-multilingual': { vehicle: [0.87, 0.95], other: [0.68, 0.84] },
};

/** The band of a model for objects of a class; a model not measured takes that of the usual one. */
export function lookBand(model: string, label: string): [number, number] {
  const bands = LOOK_BANDS[model] ?? LOOK_BANDS['clip-vit-base-patch32'];
  return label === 'vehicle' ? bands.vehicle : bands.other;
}

interface VectorAttribute {
  type?: string;
  label?: string;
  parentTrackId?: number;
}

/**
 * The object a picture vector of a segment is of, and its track. The vector names it itself; a segment lists its objects
 * one a class with the track of the best one only, so by the track a car seen while somebody walked by was a person.
 */
export function objectOf(segment: RecordedSegment | undefined, attribute: VectorAttribute | undefined): { label: string; trackId?: number } {
  if (!attribute) return { label: '' };
  const track = attribute.parentTrackId === undefined ? {} : { trackId: attribute.parentTrackId };
  if (attribute.type === 'clip' && !NO_OBJECT.has(attribute.label ?? '')) return { label: attribute.label!, ...track };
  const detections = (segment?.detections ?? []) as { label?: string; trackId?: number }[];
  const parent = attribute.parentTrackId === undefined ? undefined : detections.find((d) => d.trackId === attribute.parentTrackId);
  return { label: parent?.label ?? detections[0]?.label ?? (attribute.type === 'clip' ? '' : (attribute.label ?? '')), ...track };
}

export class SemanticIndex {
  /** model → its vectors' index; read from the table in the background (warm), then kept in step */
  private indexes = new Map<string, VectorIndex>();
  private warming?: Promise<void>;
  private warmed = false;
  private bands = new Map<string, [number, number]>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS clip_vectors (
        event_id TEXT NOT NULL,
        seg INTEGER NOT NULL,
        attr INTEGER NOT NULL,
        camera_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        label TEXT NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        PRIMARY KEY (event_id, seg, attr)
      );
      CREATE INDEX IF NOT EXISTS clip_vectors_model ON clip_vectors (model);
      -- whether an event has a vector of a model, from the index alone: asked by its model, every vector of the model
      -- was read for every event (12.5 s a pass of the search index on the bench, minutes on its cold HDD)
      CREATE INDEX IF NOT EXISTS clip_vectors_event_model ON clip_vectors (event_id, model);
      -- the events a model of the VION Video service has seen: most have nothing to file (nobody in them, no recording
      -- any more), and by their vectors alone those would be looked at again in every pass
      CREATE TABLE IF NOT EXISTS action_looks (
        event_id TEXT NOT NULL,
        model TEXT NOT NULL,
        pieces INTEGER NOT NULL,
        PRIMARY KEY (event_id)
      ) WITHOUT ROWID;
    `);
  }

  /** Stores the CLIP vectors carried by the event's segments (idempotent per segment/attribute). */
  public ingest(event: RecordedEvent): number {
    let added = 0;
    const insert = this.db.prepare('INSERT OR REPLACE INTO clip_vectors (event_id, seg, attr, camera_id, ts, label, model, vec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    event.segments.forEach((segment, seg) => {
      (segment.attributes ?? []).forEach((raw, attr) => {
        const a = raw as { type?: string; label?: string; clipEmbedding?: number[]; clipEmbeddingModel?: string; parentTrackId?: number };
        if (!Array.isArray(a.clipEmbedding) || !a.clipEmbedding.length || !a.clipEmbeddingModel) return;
        const { label } = objectOf(segment, a);
        const ts = (segment as { firstSeen?: number }).firstSeen ?? event.startTime;
        const vec = normalize(a.clipEmbedding);
        const index = this.indexFor(a.clipEmbeddingModel, vec.length);
        // the row replaced gets a new rowid: the old one leaves the index of its own model (re-indexed by another)
        const old = this.rowidOf(event.id, seg, attr);
        const { lastInsertRowid } = insert.run(event.id, seg, attr, event.cameraId, ts, label, a.clipEmbeddingModel, toBlob(vec));
        if (old) this.indexes.get(old.model)?.remove(old.id);
        index?.add(Number(lastInsertRowid), vec, ts, event.cameraId);
        added++;
      });
    });
    return added;
  }

  public addScene(event: { id: string; cameraId: string; startTime: number; label: string }, model: string, vector: number[]): void {
    const vec = normalize(vector);
    const index = this.indexFor(model, vec.length);
    const old = this.rowidOf(event.id, 0, SCENE_ATTR);
    const { lastInsertRowid } = this.db
      .prepare('INSERT OR REPLACE INTO clip_vectors (event_id, seg, attr, camera_id, ts, label, model, vec) VALUES (?, 0, ?, ?, ?, ?, ?, ?)')
      .run(event.id, SCENE_ATTR, event.cameraId, event.startTime, event.label, model, toBlob(vec));
    // the motion-only events are indexed by the hundred: the index is kept in step, not read again each time
    if (old) this.indexes.get(old.model)?.remove(old.id);
    index?.add(Number(lastInsertRowid), vec, event.startTime, event.cameraId);
  }

  /**
   * The pieces of an event as the service saw them, each at its own time; none: there was nothing to see. Those of a
   * model before, or of an earlier look, go: an event is found by what one model saw, once.
   */
  public addPieces(event: { id: string; cameraId: string }, model: string, pieces: { ts: number; label: string; vector: number[] }[]): void {
    const old = this.db.prepare('SELECT rowid AS id, model FROM clip_vectors WHERE event_id = ? AND attr <= ?').all(event.id, PIECE_ATTR) as {
      id: number | bigint;
      model: string;
    }[];
    const added: { id: number; vec: Float32Array; ts: number }[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM clip_vectors WHERE event_id = ? AND attr <= ?').run(event.id, PIECE_ATTR);
      const insert = this.db.prepare('INSERT INTO clip_vectors (event_id, seg, attr, camera_id, ts, label, model, vec) VALUES (?, 0, ?, ?, ?, ?, ?, ?)');
      pieces.forEach(({ ts, label, vector }, i) => {
        const vec = normalize(vector);
        const { lastInsertRowid } = insert.run(event.id, PIECE_ATTR - i, event.cameraId, ts, label, model, toBlob(vec));
        added.push({ id: Number(lastInsertRowid), vec, ts });
      });
      this.db.prepare('INSERT OR REPLACE INTO action_looks (event_id, model, pieces) VALUES (?, ?, ?)').run(event.id, model, pieces.length);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // in step with the table only once it holds them; the rowid of a row gone may be given out again, so the old go first
    for (const row of old) this.indexes.get(row.model)?.remove(Number(row.id));
    for (const { id, vec, ts } of added) this.indexFor(model, vec.length).add(id, vec, ts, event.cameraId);
  }

  /** (before, model, limit): from the index events_state_time and the looks alone, the rows of the events are big */
  public readonly unseenSql = `SELECT id, start_ms FROM events
         WHERE state = 'ended' AND start_ms < ? AND NOT EXISTS (SELECT 1 FROM action_looks a WHERE a.event_id = events.id AND a.model = ?)
         ORDER BY start_ms DESC LIMIT ?`;

  /** The ended events begun before a time that a model of the service has not seen, newest first. */
  public unseen(model: string, limit: number, before: number): { id: string; startMs: number; cameraId: string }[] {
    const rows = this.db
      .prepare(`SELECT e.id, e.start_ms, e.camera_id FROM (${this.unseenSql}) p JOIN events e ON e.id = p.id ORDER BY e.start_ms DESC`)
      .all(before, model, limit) as unknown as { id: string; start_ms: number; camera_id: string }[];
    return rows.map((row) => ({ id: row.id, startMs: Number(row.start_ms), cameraId: row.camera_id }));
  }

  /** How much of the archive a model of the service has seen; the cameras kept from it are not counted among all. */
  public seenBy(model: string, without: string[] = []): { seen: number; all: number; pieces: number } {
    const counted = 'SELECT COUNT(*) AS n, COALESCE(SUM(pieces), 0) AS pieces FROM action_looks WHERE model = ?';
    const looks = this.db.prepare(counted).get(model) as { n: number; pieces: number };
    const kept = without.length ? `WHERE camera_id NOT IN (${without.map(() => '?').join(', ')})` : '';
    const all = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM events ${kept}`).get(...without) as { n: number }).n);
    return { seen: Math.min(all, Number(looks.n)), all, pieces: Number(looks.pieces) };
  }

  /**
   * Reads the vectors into their indexes in the background, once; the searches wait for it. A failed read is tried
   * again by the next search.
   */
  public warm(): Promise<void> {
    this.warming ??= loadIndexes(this.db, 'clip_vectors', this.indexes).then(
      () => {
        this.warmed = true;
      },
      (error: unknown) => {
        this.warming = undefined;
        throw error;
      },
    );
    return this.warming;
  }

  /**
   * The index a new vector of a model goes to, made when the model has none yet — also while the vectors of the table
   * are still being read. It was left to the read then, which goes by rowid, and a table gives the rowid of a deleted
   * last row out again: a vector filed under a rowid the read was past, of a model the table did not have, was in no
   * index until a restart. A row the read meets again replaces itself in the index.
   */
  private indexFor(model: string, dim: number): VectorIndex {
    let index = this.indexes.get(model);
    if (!index) {
      index = new VectorIndex(dim);
      this.indexes.set(model, index);
    }
    return index;
  }

  /** The row a vector of the event's segment and attribute is in, and the model it is of. */
  private rowidOf(eventId: string, seg: number, attr: number): { id: number; model: string } | undefined {
    const row = this.db.prepare('SELECT rowid AS id, model FROM clip_vectors WHERE event_id = ? AND seg = ? AND attr = ?').get(eventId, seg, attr) as
      { id: number | bigint; model: string } | undefined;
    return row ? { id: Number(row.id), model: row.model } : undefined;
  }

  /** (eventId, model) */
  public readonly hasVectorsSql = 'SELECT 1 FROM clip_vectors WHERE event_id = ? AND model = ? LIMIT 1';

  public hasVectors(eventId: string, model: string): boolean {
    return !!this.db.prepare(this.hasVectorsSql).get(eventId, model);
  }

  /** (model, limit): from the indexes events_state_time and clip_vectors_event_model alone */
  public readonly unindexedSql = `SELECT id FROM events
         WHERE state = 'ended' AND NOT EXISTS (SELECT 1 FROM clip_vectors v WHERE v.event_id = events.id AND v.model = ?)
         ORDER BY start_ms DESC LIMIT ?`;

  /** Ids of the ended events that have no vector of `model` yet, newest first: what the search cannot find. */
  public unindexed(model: string, limit: number): string[] {
    const rows = this.db.prepare(this.unindexedSql).all(model, limit) as unknown as { id: string }[];
    return rows.map((row) => row.id);
  }

  public deleteEvents(ids: string[], afterCommit?: (() => void)[]): void {
    if (!ids.length) return;
    const del = this.db.prepare('DELETE FROM clip_vectors WHERE event_id = ?');
    const looks = this.db.prepare('DELETE FROM action_looks WHERE event_id = ?');
    const rows = this.indexes.size ? this.db.prepare('SELECT rowid AS id, model FROM clip_vectors WHERE event_id = ?') : undefined;
    for (const id of ids) {
      for (const row of (rows?.all(id) ?? []) as { id: number | bigint; model: string }[]) {
        const remove = () => this.indexes.get(row.model)?.remove(Number(row.id));
        if (afterCommit) afterCommit.push(remove);
        else remove();
      }
      del.run(id);
      looks.run(id);
    }
  }

  public count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM clip_vectors').get() as { n: number }).n);
  }

  /**
   * Ranks events by their best-matching vector for each query embedding (one per model the encoder
   * serves). Scores are mapped onto 0..1 with the model's band so a threshold means the same for all models.
   * `filter` narrows the vectors (their time and camera) before the best are taken: a page of one camera or of one
   * day gets its own matches, not those left of the best of all.
   */
  public async search(queries: TextEmbedding[], limit = 50, threshold = 0, filter: IndexFilter = {}): Promise<ClipSearchResult[]> {
    await this.warm();
    const best = new Map<string, ClipSearchResult>();
    for (const q of queries) {
      if (!q?.embedding?.length) continue;
      const band = q.scoreBand ?? this.bands.get(q.embeddingModel) ?? DEFAULT_BAND;
      this.bands.set(q.embeddingModel, band);
      const text = normalize(q.embedding);
      for (const e of await this.scored(q.embeddingModel, text, filter)) {
        const raw = dot(text, e.vec);
        const score = Math.max(0, Math.min(1, (raw - band[0]) / (band[1] - band[0] || 1)));
        if (score < threshold) continue;
        const prev = best.get(e.eventId);
        if (!prev || score > prev.score)
          best.set(e.eventId, { eventId: e.eventId, cameraId: e.cameraId, score: Math.round(score * 1000) / 1000, timestamp: e.ts, label: e.label });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score || b.timestamp - a.timestamp).slice(0, limit);
  }

  /** The pictures of objects filed of an event, none of its whole picture. */
  public looksOf(eventId: string): { seg: number; attr: number; model: string; vec: Float32Array }[] {
    const rows = this.db.prepare('SELECT seg, attr, model, vec FROM clip_vectors WHERE event_id = ? AND attr >= 0 ORDER BY seg, attr').all(eventId);
    return (rows as unknown as { seg: number; attr: number; model: string; vec: Uint8Array }[]).map((row) => ({ ...row, vec: fromBlob(row.vec) }));
  }

  /** Whether anything is filed by a model: a picture of another one has nothing to be compared with. */
  public async hasModel(model: string): Promise<boolean> {
    await this.warm();
    return (this.indexes.get(model)?.count ?? 0) > 0;
  }

  /**
   * The pictures alike to any of the asked ones, the most alike first. Whole pictures of events are left out: a yard
   * looks like the same yard. What each picture is of, the event tells (objectOf).
   */
  public async alike(queries: { model: string; vec: Float32Array }[], minScore: number, filter: IndexFilter = {}): Promise<LookHit[]> {
    await this.warm();
    const best = new Map<string, LookHit>();
    for (const { model, vec } of queries) {
      const asked = normalize(vec);
      for (const row of await this.scored(model, asked, filter)) {
        if (row.attr < 0) continue;
        const score = Math.round(dot(asked, row.vec) * 1000) / 1000;
        // a segment of two cars has a picture of each: both are kept, the event tells which is of the class asked for
        const key = `${row.eventId}/${row.seg}/${row.attr}`;
        if (score < minScore || score <= (best.get(key)?.score ?? -1)) continue;
        best.set(key, { eventId: row.eventId, cameraId: row.cameraId, seg: row.seg, attr: row.attr, ts: row.ts, score });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score || b.ts - a.ts);
  }

  /** The candidates of the model's index for a query, with what the table holds of them. */
  private async scored(
    model: string,
    query: Float32Array,
    filter: IndexFilter,
  ): Promise<{ eventId: string; seg: number; attr: number; cameraId: string; ts: number; label: string; vec: Float32Array }[]> {
    const index = this.indexes.get(model);
    if (!index) return [];
    const ids = await index.candidates(query, CANDIDATES, filter);
    const row = this.db.prepare('SELECT event_id, seg, attr, camera_id, ts, label, vec FROM clip_vectors WHERE rowid = ?');
    const out: { eventId: string; seg: number; attr: number; cameraId: string; ts: number; label: string; vec: Float32Array }[] = [];
    for (const id of ids) {
      const r = row.get(id) as { event_id: string; seg: number; attr: number; camera_id: string; ts: number; label: string; vec: Uint8Array } | undefined;
      if (r) out.push({ eventId: r.event_id, seg: r.seg, attr: r.attr, cameraId: r.camera_id, ts: r.ts, label: r.label, vec: fromBlob(r.vec) });
    }
    return out;
  }
}
